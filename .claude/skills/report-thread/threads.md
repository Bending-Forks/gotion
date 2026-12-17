# The threads of the report

Every section of `docs/design.md`, `docs/implementation.md`, `docs/devops.md` and `docs/conclusions.md`, with their includes, is owned by exactly one thread below. A section is named as `file › heading`; inside a long section without subheadings, a paragraph is named by its bold lead, or by its first words in quotes. The home page (`docs/index.md`), the introduction and the analysis are owned by no thread.

The weight is how much report the thread owns, plus how much code it reads: S up to about 3k words, M up to about 6k, L beyond, or a lot of code.

```
level 0   T00 skill and map
level 1   T01 Go ◄T00          T03 CRDT ◄T00            T12 Tests ◄T00
level 2   T02 Events ◄T01      T07 Identity ◄T01        T04 Session ◄T03        T13 CI/CD ◄T12
level 3   T05 Routing ◄T04     T06 Client ◄T03,T04      T08 Roles ◄T02,T04,T07
level 4   T09 Pages ◄T04,T08   T10 Discussion ◄T02,T08  T11 Observability ◄T04,T05  T14 Deployment ◄T05,T13
level 5   T15 Overview ◄T01..T14
level 6   T16 Closing ◄T15
```

## T01 Go services: chassis, hexagon, persistence

Blocked by T00. Weight M.

Terms: chassis, hexagon, port, adapter, Database per Service, pgx, sqlc, goose, oapi-codegen, `PORT`.

Code: `packages/chassis/`, `services/{account,membership,discussion,notification}/` (`main.go`, `internal/`, `migrations/`), the fitness functions in `tests/`.

Owns:

- `_includes/architecture.md` › Hexagonal Architecture
- `_includes/adr.md` › ADR-06, ADR-07
- `_includes/go-services.md` › the opening paragraph and the table, **The chassis module**, "Every Go service reads `PORT`", **Code generation.** and **Data access.**

### Decisions

- The hexagonal diagram distinguishes access to a page from the live Admin check for export and shows Account asking about fellows.

- ADR-06 explains how `PageLog` assigns consecutive sequence numbers, the primary key rejects duplicates and the commit makes the append durable.

- ADR-07 distinguishes the facilities shared by both runtimes from those used only by callers, consumers or publishers. Only Account, Membership and Discussion use the outbox.

- ADR-07 compares the runtimes and the table in *Go services and API gateway* explains how Go uses each library. Only the four Go domain services generate strict REST servers. The gateway generates models for its own API and Editing registers routes by hand.

- *Hexagonal Architecture* distinguishes the operations that inbound adapters call from the outbound interfaces that the application declares.

- *Hexagonal Architecture* mentions in-memory adapters to show how unit tests use ports. *Testing* describes the integration fixtures.

- *Go services and API gateway* lists libraries once in the table. The chassis paragraphs cover query failures, probes, request metrics and shutdown.

- ADR-07 explains how Watermill shares a transaction, preserves order and coordinates publishers. *Events* in *Go services and API gateway* covers polling, retries and cleanup.

### Notes from other threads

None yet.

## T02 Events between services

Blocked by T01. Weight M.

Terms: Kafka, event, envelope, outbox, Polling Publisher, Forwarder, idempotent consumer, at least once, policy, cascade, AsyncAPI, JSON Schema, contract.

Code: `api/`, `packages/chassis/{event,outbox,consumer,contracttest}/`, `services/*/api/`, the Kafka adapters of `services/editing/src/adapters/`.

Owns:

- `_includes/tactical-design.md` › Rules across aggregates
- `_includes/patterns.md` › Event delivery
- `_includes/microservices.md` › Contracts
- `_includes/adr.md` › ADR-05, ADR-08
- `_includes/go-services.md` › **Events.**
- `_includes/editing-service.md` › **Direct publication.**; **The consumers**
- `_includes/testing.md` › Cross-service cascades; Contract tests

### Decisions

- *Rules across aggregates* keeps the policy table and traces to the stories. First-workspace creation can fail after registration and retry at sign-in.

- *Event delivery* explains why the cascade needs no compensation. Page Deleted signals session closure before processing children, then drops content. Discussion works independently.

- ADR-05 records the polling trade-off and the simulated broker outage. The authorization test times the client-visible refusal or close. The role lag metric ends when Editing applies the event.

- *Events* in *Go services and API gateway* covers polling, retries, deduplication and cleanup. ADR-07 keeps the ordering and publisher coordination details.

- *Direct publication* and *The consumers* explain how replay recovers a pending sub-page deletion and why Block Deleted can still be lost. Separate groups keep revocations independent of deletion.

- *Contracts* defines the envelope, HTTP conventions, redelivery and versioning. ADR-08 limits compatibility claims to recorded interactions. Only some events cross runtimes.

- *Contract tests* keeps the Page Deleted example and distinguishes OpenAPI response validation in Go from Editing's in-memory checks. *Cross-service cascades* keeps the interrupted deletion and database checks because the API can hide stale rows.

### Notes from other threads

- T11 → ADR-05, Compliance. The security test times the request to Membership through refusal or disconnection (`deploy/compose/tests/authorization.test.mjs:165–201`). Only `editing_roles_lag_seconds` times `occurredAt` through the local commit (`services/editing/src/adapters/metrics.ts:26–27`).

## T03 CRDT and the block tree

Blocked by T00. Weight L.

Terms: CRDT, replica, operation, Fugue, sequence, join point, mark, style, position key, Page Block Tree, block, division, move.

Code: `packages/crdt/`, `services/editing/src/domain/`.

Owns:

- `_includes/tactical-design.md` › Page Block Tree
- `_includes/adr.md` › ADR-01, ADR-11
- `_includes/crdt.md`, all of it
- `_includes/editing-service.md` › **The Page Block Tree**
- `_includes/experiments.md` › Single-block collaboration without Yjs

### Decisions

- *Join points* illustrates the extra marker and join needed to split nested text. The test table keeps the outcomes of conflict resolution and withdrawal.

- **The sequence follows Fugue** explains non-interleaving. **The sequence** covers insertion positions and skips page markers when assigning text. Without a preceding text block, Editing accepts the character but hides it. The client never produces one. No Bug task.

- **Join points** explains every join, including neighbours, and resolves conflicts by identity. **Identities** defines QA-05 ordering and move timestamps (counter, then replica number).

- **The replica** covers the last-writer-wins register and separates adapter queries from Editing checks. Update covers joined blocks and the QA-09 limit on independent properties.

- **Tests of the replica** keeps each case and outcome, grouped by behaviour.

- Only ADR-01's Status changes. It points to ADR-11 for joins and compliance beyond neighbours, ADR-04 for runtimes and ADR-10 for routing and failure without automatic failover.

- Keep accepted ADR-11 intact. Removing a marker would transfer the following characters. Editing accepts hidden text edits in deleted blocks. The Page Block Tree command table records that the client hides joined threads (`client/web/src/editor/Margin.tsx`). No Bug task.

- Page Block Tree distinguishes malformed messages (4400) from refusals, explains why Block Moved triggers no policy and mentions rebuilding immediately or at the next join. ADR-02 covers append failures.

- Editing service describes the two validation stages and event derivation. Page Block Tree owns the rules.

- The prototype tested one block without persistence. Validation measures the scenarios on the system.

### Notes from other threads

None yet.

## T04 Real-time session and durability

Blocked by T03. Weight L.

Terms: session, Join session, Submit edit, Leave session, acknowledgement, session log, `seq`, snapshot, replay, presence, queue, crash.

Code: `services/editing/src/` (`app/session.ts`, `adapters/log-store.ts`, `adapters/http.ts`, `main.ts`), `deploy/kubernetes/tests/chaos.test.mjs`.

Owns:

- `_includes/tactical-design.md` › Editing (the introduction of the bounded context); Real-time Editing Session
- `_includes/microservices.md` › Services › Editing: the table
- `_includes/adr.md` › ADR-02
- `_includes/editing-service.md` › the opening paragraph and table through **The append to the session log**, **The session of a page** through **Presence.**, **Bounds.** and **Tests.** including the list
- `_includes/testing.md` › Chaos test of Editing
- `_includes/experiments.md` › Crash recovery before and after seeding the workspace
- `devops.md` › Benchmark › QA-04 crash recovery

### Decisions

- *Join session* distinguishes resume from replacement. The client diagram shows the consequences for pending edits. The listener diagram shows the commit boundary for revocations and the table keeps recovery and race conditions.

- **Real-time Editing Session** owns replica identity, presence and closure. **Editing** in Services distinguishes event-sourced content from the other tables.

- Keep accepted ADR-02 intact. **Submit edit** gives the send order after commit and any sub-page creation. Editing sends the ack first, then the relays. A missing ack can still mean the edit committed.

- **Join session** distinguishes a fresh snapshot from resumed delivery. Presence follows catch-up. **CRDT package** lists the close codes and client responses.

- **Snapshots** explains compaction, incremental writes, sub-page repairs and startup replay. The full log remains available for retries and older replicas.

- **Tests** groups the checks by boundary. **Chaos test of Editing** measures recovery until every affected editor gets an ack for a new edit. **Experiments** compares the three runs and **Benchmark** reports the QA-04 verdict.

### Notes from other threads

None yet.

## T05 Routing and scaling of Editing

Blocked by T04. Weight S.

Terms: instance, hash of the page, StatefulSet, relay, reconnect, single point of failure, CAP, fault model.

Code: the routing to Editing in `services/gateway/`, `deploy/kubernetes/editing.yaml`, the reconnection in `client/web/src/session.ts`.

Owns:

- `_includes/microservices.md` › State and scaling
- `_includes/adr.md` › ADR-10
- `devops.md` › Deployment › Kubernetes › "A headless Service gives `editing-0` and `editing-1` stable names"

### Decisions

- **State and scaling** links ADR-10 for the routing rule, the thresholds of the heartbeat, the change of `N` and the alternatives to one relay per page. It keeps what ADR-10 does not say: the scaling of the other services, the three layers against two relays for one page, why a heartbeat rather than a timeout on the ack, and the fault model with its CP choice.

- State and scaling no longer spells the DNS names of the instances, so the note below needs no change there: the absolute names and their reason stay in **The API gateway** (Go services) and **Chaos test of Editing**.

- The single points of failure and the plan for several hosts are told in Future works › **Replicated stores**; State and scaling names them and links there.

- Keep accepted ADR-10 intact. Its Compliance says that the gateway and Editing test the same expected instances: the gateway test derives them from `hash/fnv` of Go, and Editing pins them on the same page ids, which is the same check in effect.

- The headless Service paragraph of Kubernetes gives the names, `Parallel` pod management and the probes, and leaves to State and scaling that a crash keeps the other instance writable.

### Notes from other threads

- `_includes/microservices.md` › State and scaling uses short DNS names. Both lists in `deploy/kubernetes/kustomization.yaml` use absolute names with the final dot. **Chaos test of Editing** explains the failure that prompted the change.

## T06 Web client

Blocked by T03, T04. Weight L.

Terms: BlockNote, ProseMirror, adapter, cursor, undo, input method, WebSocket, layout, page view.

Code: `client/web/src/` (`editor/`, `session.ts`, `components/`, `routes/`).

Owns:

- `_includes/editing-client.md`, all of it
- `_includes/experiments.md` › Comparing BlockNote, Slate and plain ProseMirror behind one adapter; Headless network and CRDT latency versus browser paint on 500-block pages
- `_includes/testing.md` › Browser tests

### Decisions

- The adapter diagram shows both directions of the edit path. The table retains identity, composition, selection and undo constraints. The reconnect diagram shows which operations survive.

- **Editing client** keeps each mechanism of the adapter and the session with its reason, and drops the walk-through of each edge case: the code and its tests hold the cases.

- The close codes and their meaning are in the table of **CRDT package**; Editing client gives only what the client adds: a 1000 it did not ask for, the one reload, the navigation after 4403.

- The thresholds of the ping are in ADR-10; Editing client says only that the session counts messages rather than reading the clock.

- The definitions of the measures are in **Application Metrics** (Observability) and Monitoring; Editing client keeps how the browser times the paint and sends the measures.

- The cost of the adapter and the undo history emptied after a refusal are limits told in Future works › **Shortcuts in the code**, which Editing client links.

- **Headless network and CRDT latency** keeps the comparison of the headless and browser figures; the verdicts of the scenarios are in **Benchmark**.

- **Browser tests** keeps the browser part of the export test; the check that an export leaves the main workspace and an open session alone belongs to the authorization matrix (note to T08).

### Notes from other threads

None yet.

## T07 Identity, sign-in token and gateway

Blocked by T01. Weight M.

Terms: user, workspace, sign-in, JWT, Ed25519, cookie, Argon2id, gateway, API composition, profile.

Code: `services/account/`, `services/gateway/`, `packages/chassis/token/`.

Owns:

- `_includes/tactical-design.md` › Account (the introduction of the bounded context); User; Workspace
- `_includes/microservices.md` › Services › Account; API Composition
- `_includes/adr.md` › ADR-09
- `_includes/go-services.md` › "Only Account and the gateway import `token/`"; **The API gateway**; **Account**

### Decisions

- The Account diagram shows Register using two ports and the RegisterUser factory. *User* distinguishes sign-in attempts from User state and a saved main workspace from client navigation.

- *User* defines profile visibility. A request including other users fails if Membership is unavailable. A separate self lookup still works.

- *API Composition* owns the three directory queries, pending invitations and when to skip the main workspace lookup. *The API gateway* covers routing, header handling and deadlines.

- ADR-09 keeps the signing, transport and expiry alternatives, WebSocket limits and internal trust boundary. *Deployment* covers Traefik configuration.

- *Account* in *Go services and API gateway* explains uniqueness, first-workspace recovery, throttling across replicas and transaction boundaries. Workspace Renamed and Main Workspace Changed stay local.

### Notes from other threads

- `_includes/go-services.md` › **The API gateway** repeats the hash of ADR-10 (FNV-1a of the page id in lower case, so another spelling reaches the same instance): a link to ADR-10 says it.

## T08 Roles and authorization

Blocked by T02, T04, T07. Weight L.

Terms: role, member, Workspace Membership, owner, editor, viewer, copy of the roles, `accesses`, Member Removed, timeout, circuit breaker, query between services.

Code: `services/membership/`, `services/editing/src/adapters/membership-api.ts` and the copy of the roles in Editing, `packages/chassis/queryclient/`.

Owns:

- `_includes/tactical-design.md` › Membership (the introduction of the bounded context); Workspace Membership; Roles
- `_includes/microservices.md` › Services › Membership; Dependencies at run time
- `_includes/adr.md` › ADR-03
- `_includes/go-services.md` › **Membership**
- `_includes/editing-service.md` › **A member who loses the access** and "A Join session reads the role before it enters the queue"; **The copy of the roles**; **The calls to Membership**
- `_includes/testing.md` › Authorization matrix
- `_includes/experiments.md` › Membership event lag to Editing's role copy
- `devops.md` › Benchmark › Queries between services

### Decisions

- *Roles* lists page tree reads for all roles. *Workspace Membership* owns the last-Admin rule. A member and an invitee can be fellows. A mixed profile request fails if Membership is unavailable, while a separate self lookup still works.

- *Membership* lists memberships and pending invitations separately. *API Composition* owns the conditional lookup of the main workspace.

- ADR-03 explains why Editing shares a persistent access table across instances. A local grant takes precedence over a cached denial. Export always requires a current Admin check.

- *Dependencies at run time* owns the failure policy, deadlines, retry and circuit thresholds. *Editing service* covers negative caching, revocation races and listener recovery. The query benchmark distinguishes handler time from round trips.

- *Authorization matrix* keeps the profile and export checks and times the first refusal or disconnection. The 1 s threshold is diagnostic in CI, with a 30 s limit. *Experiments* distinguishes the client timings from the event-to-commit histogram and *Benchmark* gives the p99 verdict.

### Notes from other threads

- T12 → *Authorization matrix*. Editing can still acknowledge edits while the demotion event travels from Membership. The test submits edits until the first refusal and measures the delay (`deploy/compose/tests/authorization.test.mjs:187–201`). Avoid promising that the very next edit fails.

- `_includes/testing.md` › Authorization matrix lists the export among the operations of the table, but not what `deploy/compose/tests/authorization.test.mjs` (the test at line 80) also checks: the download leaves the main workspace and an open session alone. Browser tests no longer says it.

- T07 → *Membership* and *Dependencies at run time* in `_includes/microservices.md`. Include pending invitations separately from memberships. The gateway asks for main only with memberships (`services/gateway/internal/directory/directory.go:68–111`). See *API Composition*.

## T09 The page tree

Blocked by T04, T08. Weight M.

Terms: page, page tree, root page, sub-page, page block, title, icon, cover, Page Deleted, Session Closed, Page Tree Changed, workspace export, Markdown, ZIP.

Code: `services/editing/src/` (the pages, the sub-pages, the deletion, the workspace export), `client/web/src/pageTree.ts`, `client/web/src/routes/Settings.tsx`.

Owns:

- `_includes/tactical-design.md` › Page
- `_includes/microservices.md` › Services › Editing: from "When a user opens a workspace" to **Export workspace.**
- `_includes/adr.md` › ADR-13
- `_includes/editing-service.md` › **The pages**; **Session Closed.**; **Page Tree Changed.**; **Set title, icon, cover**; **The page tree**; **Workspace export.** and the four paragraphs after it; **The root page**; **The sub-pages**; **The deletion of a page**
- `_includes/testing.md` › Workspace export

### Decisions

- *Page* distinguishes the root invariant from the wait for Workspace Created. Insertion waits for the sub-page policy before the ack and relays. A parent deleted first leaves no child. Deletion also cascades from ancestors.

- *Session Closed* distinguishes sending the notification from closing the session. *The deletion of a page* gives the order of the cascade. An edit can still get an ack after cleanup and late writes can leave unreachable rows.

- *Editing* in Services distinguishes the committed tree from client copies. ADR-13 owns notification delivery, recovery and the limits of whole-page metadata replacement. *Editing service* covers validation. ADR-03 owns the access checks.

- *Workspace export* in Editing service explains the initial index, the consistent read per page and the checks before the ZIP directory. *Testing* keeps the measurements and distinguishes the disappearance of an unread child from a change after the page was read.

### Notes from other threads

None yet.

## T10 Discussion and Notification

Blocked by T02, T08. Weight S.

Terms: comment, thread, reply, resolve, mention, notification, recipient.

Code: `services/discussion/`, `services/notification/`.

Owns:

- `_includes/tactical-design.md` › Discussion; Comment Thread; Notification (the introduction of the bounded context and the aggregate)
- `_includes/microservices.md` › Services › Discussion; Notification
- `_includes/go-services.md` › **Discussion**; **Notification**

### Decisions

- *Comment Thread* distinguishes the page lookup from validation of a block anchor. *Discussion* in Services covers the membership check for a nonempty list.

- *Discussion* in Go services explains the second read under the thread lock. Deletion can win and cause the reply to fail. Neither order recreates a thread.

- *Notification* in Tactical Design owns the status transitions, including Raised directly to Read. The service table describes delivery on listing. *Go services* explains the conditional update that prevents a late delivery from reversing a read.

### Notes from other threads

None yet.

## T11 Observability, SLOs and benchmark

Blocked by T04, T05. Weight M.

Terms: metric, histogram, health check, log, SLI, SLO, error budget, burn rate, Prometheus, Grafana, load generator, seeding, benchmark.

Code: `packages/chassis/{health,metrics,logging}/`, the metrics of `services/editing/src/adapters/`, `client/web/src/measures.ts`, `deploy/kubernetes/{monitoring,prometheus.yaml,grafana.yaml}`, `tests/load/`.

Owns:

- `_includes/patterns.md` › Observability
- `_includes/editing-service.md` › **Metrics.**; **The measures of the client**
- `_includes/testing.md` › Load generator and reference dataset
- `_includes/experiments.md` › the opening paragraph; Workspace sizing and seeding footprint
- `_includes/monitoring.md`, all of it
- `devops.md` › Benchmark: the opening paragraph; Machine, deployment and seeded workspace; Runtime scenario results; Observed Prometheus histograms and SLOs

### Decisions

- **Health Check API** distinguishes liveness, readiness and QA-04 recovery. The gateway has no database. Only Editing checks Kafka and startup replay. The chaos test waits for every affected editor to get an ack for a new edit.

- **Application Metrics** defines the browser timings. Editing sends the ack before relaying. The browser times the last ack from `beforeinput` and uses submission time for the round trip in the QA-02 estimate.

- **Editing service** explains the internal metrics and batch contract. **Monitoring** owns the six objectives, the shared bucket calculation, the readiness proxy and its limitations, budget alerts and their CI check.

- **Load generator and reference dataset** explains repeatability and convergence. **Workspace sizing and seeding footprint** gives the measured footprint and the projection that ruled out the default size.

- Keep **Benchmark** in `devops.md` unchanged. **Application Metrics** defines browser timing and **Monitoring** explains how the SLOs are calculated.

### Notes from other threads

- `_includes/patterns.md` › Observability equates readiness with QA-04 recovery. The chaos test waits for every affected editor to get an ack for an edit sent after rejoining (`deploy/kubernetes/tests/chaos.test.mjs`, lines 130–156); *QA-04 crash recovery* in DevOps reports 3.633 s for readiness and 11.464 s for full recovery in the slowest trial. Compose can forward joins before readiness.

- `_includes/patterns.md` › Observability treats ack and relays as simultaneous. Distinguish the shared timing boundary from send order in **Submit edit** (`services/editing/src/app/session-log.ts` and `session.ts`).

- T06 → `devops.md` › **Runtime scenario results**. Browser `ack` starts at `beforeinput` and ends when Editing acknowledges the last operation for that keystroke. The browser uses submission time to measure the round trip (`client/web/src/editor/Editor.tsx:49-74` and `client/web/src/session.ts:223-230,373-382` at benchmark commit `2db9dca`).

## T12 Tests and acceptance

Blocked by T00. Weight S.

Terms: test level, invariant, acceptance scenario, Gherkin, Godog, coverage, quality gate.

Code: `deploy/compose/tests/`, `docs/_includes/features/`, `tests/`, `scripts/coverage.sh`.

Owns:

- `_includes/testing.md` › the opening paragraph; Invariants; Acceptance scenarios
- `_includes/adr.md` › ADR-12
- `devops.md` › Quality Assurance; Test coverage

### Decisions

- *Browser tests* keeps the acknowledgement check and visible outcomes. The export table separates the two storage setups and retains the deadline regression.

- ADR-12 records the minimum of three US-02 cases tagged `@export`. The count alone cannot guarantee one case per role.

- *Quality Assurance* describes the representative paths tested by the QA-09 ESLint fixtures. Reviewers still check tag comparisons and schema changes.

- *Invariants* distinguishes the QA-06 diagnostic above 1 s from the 30 s test timeout. The benchmark estimates p99 separately for removals and demotions.

- *Testing* keeps one forbidden import as an example and links to *Quality Assurance* for the checks on the rules themselves.

- ADR-12 explains how the report and Godog share features and select cases. *Acceptance scenarios* covers the cases, how to add a story and how to run the suite.

- *Invariants* keeps the QA-04 to QA-07 summary to explain what each suite proves. The four QA-07 examples cover different failure modes in the domain, application, database and HTTP handler.

### Notes from other threads

None yet.

## T13 Process, CI/CD and releases

Blocked by T12. Weight M.

Terms: monorepo, worktree, branch, pull request, ruleset, signed commit, Conventional Commits, CI, CD, workflow, Renovate, SemVer, release, image.

Code: `.github/`, `scripts/`, `.husky/`, `renovate.json`, `package.json`, `go.work`.

Owns:

- `devops.md` › its introduction; Project Structure; VCS & Repo; CI/CD; SemVer and releases

### Decisions

- *Project Structure* distinguishes domain service migrations from the gateway. *VCS & Repo* separates automatic Git signing from the rebase script and the required check from all checks queried by `gh pr checks`.

- *Pipeline design* keeps three selection examples and the OS and runtime matrix. *Continuous Integration* explains how `success` treats skipped, cancelled and failed jobs without a fixed job count.

- *Continuous Delivery* states the scope of QA-08. Images are already built when the installer timer starts. Installation and publication build separately and CI does not compare their digests.

- *Dependencies and automation* keeps license checks, update policy and separate reporting workflows. *SemVer and releases* keeps the version table, worked example and digest check on retry.

### Notes from other threads

None yet.

## T14 Deployment and multiplatform

Blocked by T05, T13. Weight S.

Terms: runtime, Go, Node.js, image, Dockerfile, Compose, Kubernetes, kind, Minikube, installation, backup, upgrade.

Code: `deploy/`, `services/go.Dockerfile`, `services/editing/Dockerfile`, `client/web/Dockerfile`, `compose.yaml`.

Owns:

- `_includes/adr.md` › ADR-04
- `_includes/multiplatform.md`, all of it
- `devops.md` › Deployment, except the paragraph of T05

### Decisions

- ADR-04 uses `/health/live` and `/health/ready`, limits cross-language contract tests to interactions with Editing (matching ADR-08) and checks Editing's single-threaded snapshot yield through PostgreSQL integration tests rather than the QA-01 Prometheus SLI.

- *Multiplatform* owns local runtime floors (`go.work`, `package.json`, `.nvmrc`), why Node.js 24 is bounded by jsdom and Confluent's native bindings, and how the shared TypeScript CRDT runs via type stripping and workspace symlinks. It avoids Renovate-bumped Dockerfile patch tags and links to *Pipeline design*, *Containerization* and *Testing*.

- Keep *Deployment* in `devops.md` unchanged; every claim matches the Dockerfiles, Compose files, Kubernetes manifests, scripts and commit `dae264e`.

### Notes from other threads

- T01 → ADR-04, Consequences. Replace `/health` with the two endpoints `/health/live` and `/health/ready` or simply “health checks” (`packages/chassis/health/health.go:10–13` and `services/editing/src/adapters/http.ts:29–33`).

- T02 → ADR-04, Compliance. Cross-language tests apply when producer and consumer use different runtimes. Member Invited and Comment Posted both reach a Go consumer from Go (`services/notification/internal/adapters/kafka/consumer.go:27–28`). See ADR-08.

## T15 Overview

Blocked by T01 to T14. Weight M.

It keeps the overview short and links to the sections the other threads chose as the home of each fact.

Terms: bounded context, context map, subdomain, component, connector, decomposition, pattern.

Code: the pictures in `docs/assets/` and their sources, `docs/assets/context-map/gotion.cml`.

Owns:

- `design.md`, its introduction
- `_includes/strategic-design.md`, all of it
- `_includes/tactical-design.md` › Building blocks; Changes from the board
- `_includes/architecture.md` › Components and Connectors
- `_includes/microservices.md` › the opening paragraph; Decomposition; the introduction of Services
- `_includes/patterns.md` › the catalog of the patterns, before Observability
- `_includes/adr.md` › the opening paragraph

### Decisions

- *Bounded Contexts* maps subdomains to aggregates. *Decomposition* owns the trade-offs, including per-component releases and a coordinated Kubernetes deployment.

- *Context Map* distinguishes the creator ID, fellows and access translation. *API Composition* owns the directory including pending invitations.

- *Components and Connectors* shows the ack before relay, the self-subscription for deletion and the limits of replay. *Editing service* owns queue exceptions and failed appends. ADR-02 stays as accepted.

- *Building blocks* distinguishes live sessions from persistent state. *Changes from the board* keeps the changes and their reasons.

- The pattern catalog links to the evidence for local access misses, token checks, recorded interactions, page routing and estimated measurements.

None yet.

### Notes from other threads

- T11 → `_includes/patterns.md` › catalog. **Application Metrics** uses proxies for QA-02 and QA-04. **Exception Tracking** includes Go error logs, which can reach Sentry as a message without an exception (`packages/chassis/logging/logging.go:38–62`). Avoid promising a stack trace for every event.

- `_includes/architecture.md` line 40 repeats the failure of an append and the rebuild, told in ADR-02 and Page Block Tree; and "at the same instant" is wrong: the ack goes before the relays (`services/editing/src/app/session-log.ts`, `append`).

- `_includes/architecture.md` › Data flow assumes every reconnect preserves pending edits. A fresh join discards them (`client/web/src/session.ts`, lines 348 to 363). **Bounds** in Editing service explains the exceptions to the 1 MiB output limit for join replies, an empty buffer and Session Closed.

- `_includes/tactical-design.md` › Building blocks says repositories store and load each aggregate whole. Editing keeps live sessions in memory and reconstructs page content from snapshots and the log (`services/editing/src/app/session.ts`).

- T01 → *Context Map* and the Editing diagram in `docs/assets/components-and-connectors/hexagonal.drawio`. Limit the read/change distinction to page access. Show workspace export and its separate Admin check. Editing asks Membership directly because its local copy gives Admin and Editor the same access (`services/editing/src/main.ts:61–64` and `services/editing/src/adapters/membership.ts:45–47`).

- T07 → *Context Map* in `_includes/strategic-design.md`. Account asks Membership for fellows (`services/membership/api/openapi.yaml:303`). The gateway also receives pending invitations. Membership needs the creator ID as well as the workspace ID (`services/account/api/contracts/membership/workspace-created.json:9`).

- T02 and T07 → *Patterns* catalog. Limit the Access Token claim to authenticated client requests and upgrades (`services/gateway/internal/auth/auth.go:14–21`). Contract tests detect breaks in recorded interactions, as ADR-08 explains.

- T08 → *Patterns* catalog in `_includes/patterns.md:14,17`. The CQRS view avoids a call only on a hit. On a miss Editing can query Membership before the ack (`services/editing/src/adapters/roles.ts:48–49`). Drop the count of five queries and link to *Dependencies at run time*.

- T14 → *Decomposition* in `_includes/microservices.md:19`. Says each service is "built, tested, versioned and deployed alone". Build, test and SemVer releases are per component, but Kubernetes deploys and upgrades all seven images together under one commit tag (`deploy/kubernetes/kustomization.yaml:76–90`, `deploy/README.md:115`) and Editing and the client upgrade together (ADR-04). Soften "deployed alone".

## T16 Closing

Blocked by T15. Weight M.

It compares Future works with the `ponytail:` comments of the code (`grep -rn 'ponytail:'`, outside `node_modules/`), each limit in both or in neither, and checks the links and anchors across the report, which the other threads may have broken by cutting text.

Code: every `ponytail:` comment.

Owns:

- `conclusions.md`, all of it

### Decisions

- *Benchmark findings* separates headless convergence from browser rendering. Keep the QA-01 shortfall, the page difference, the QA-04 recovery bound and the limits of the sample. *Benchmark* holds the full results.

- *Future works* covers late writes after page deletion and the gap between the client and ADR-11 on comments after a join. *Editing service* explains the race. Keep the accepted ADR and the current behaviour in *Page Block Tree*.

- *Future works* keeps sequence growth separate from the block update and move histories. Only the 17 limits marked with `ponytail:` belong in *Shortcuts in the code*, one paragraph each.

- *Out of scope* keeps the plan for several hosts and adds pod isolation. *State and scaling* owns the fault model, *Observability* in Design the logging choices and ADR-09 the trust boundary.

- *Shortcuts in the code* distinguishes the existing style endpoints and parent index from the proposed interval lookup and batch query. Reordering siblings must preserve weights even when a longer subsequence exists.

- Check links against the rendered chapters, including the anchors that the Overview indexes generate. All internal targets resolve.

### Notes from other threads

- T11 → `conclusions.md` › **Observability** repeats the exclusions and stdout logging from Design. Link there and keep only what a future deployment would need to add.

- Future works: the deleted characters, the markers and the join points stay in the sequence for good (CRDT package › **The sequence**); no `ponytail:` comment marks it.

- Future works: the client does not show the threads of a joined block on the block that shows its text, as ADR-11 decides (`client/web/src/editor/Margin.tsx`).

- T09 → `conclusions.md` › Future works. If still open, cover the race in *Session Closed*. The cascade waits for the notification to be sent, so a late append, snapshot or replica allocation can leave rows after cleanup (`services/editing/src/app/page-deleted.ts:7–10,27–31`).

- T14 → `conclusions.md` › *Out of scope*. Both `devops.md:199` and ADR-09 (`_includes/adr.md:328`, plus `deploy/kubernetes/.claude/rules/kubernetes.md:34`) note that the cluster lacks `NetworkPolicy` isolation between pods, but *Out of scope* does not list it. Decide whether to add an entry there.
