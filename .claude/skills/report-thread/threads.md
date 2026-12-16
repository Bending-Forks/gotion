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
- `_includes/go-services.md` › the opening paragraph and the table; **The chassis module** and its list; "Through the chassis, every Go service reads `PORT`"; **Code generation.**; **Data access.**

### Decisions

None yet.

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

None yet.

### Notes from other threads

None yet.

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

- The content of a block is a last-writer-wins register (CRDT package › **The replica**), and characters after the marker of a page block go to the block before, or to no block (**The sequence**); the paragraph on Update keeps only the limit of setting a property (QA-09) and the update of a joined block.

- Every join, between neighbours too, inserts a join point; which of two joins has no effect follows from the order of identities, told once in **Join points**.

- That plain Fugue does not interleave is told in **The sequence follows Fugue**; **The sequence** keeps only why the protocol carries the parent and the side.

- Identities are ordered by counter, then replica number (**Identities**): that order is the "greater identity" of QA-05 and the timestamp of the moves.

- The Status of ADR-01 points to ADR-11 (join, Compliance beyond neighbours), ADR-04 (runtimes) and ADR-10 (routing and failure, no automatic failover); its body stays as written.

- ADR-11 says the client shows the threads of a joined block on the block that shows its text (`adr.md`, the Consequences); the client hides them (`client/web/src/editor/Margin.tsx`). The ADR is Accepted and stays; Page Block Tree › the table of commands tells the current behaviour. No Bug task, by choice.

- ADR-11 also says that removing the marker would give the characters before it to the block before (it is those after it), and that Editing refuses any change inside a deleted block (it accepts text, kept hidden). Accepted, so it stays.

- Repetition kept: **Tests of the replica** keeps every case with its outcome (divisions, withdrawals, reports), since each tells what the replica ends as.

- What the replica gives the adapter is one list in **The replica**; the checks of Editing a second one.

- The failure of an append is told in ADR-02; Page Block Tree says only that Editing rebuilds the tree from the log, at once or at the next join.

- Why no policy follows Block Moved is told in Page Block Tree; Editing service › **The Page Block Tree** lists the events only.

- A field the type does not have, or a value out of its range, closes the connection as malformed (4400) before the tree: Page Block Tree tells it apart from a refusal.

- A character with no block before it that holds text belongs to no block and is not shown (**The sequence**). Editing accepts it, and the client never makes it, since its page block has no text: no Bug task.

- The experiment covered one block without persistence; the scenarios are measured on the system (Validation).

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
- `_includes/editing-service.md` › the opening paragraph and the table; **Start and readiness.**; **The append to the session log**; **The session of a page**; **One queue per page.**; **Join session.**; **Submit edit.**; **A failed append.**; **Snapshots.** and the three paragraphs after it; **Leave session**; **Presence.**; **Bounds.**; **Tests.**
- `_includes/testing.md` › Chaos test of Editing
- `_includes/experiments.md` › Crash recovery before and after seeding the workspace
- `devops.md` › Benchmark › QA-04 crash recovery

### Decisions

None yet.

### Notes from other threads

- `_includes/editing-service.md` › **Snapshots** (line 37) links ADR-01 for the history the CRDT keeps; *CRDT package* tells it.

- `_includes/editing-service.md` line 47: presence reaches a resumed replica after the Relayed messages that catch it up, not right after Session Joined (`services/editing/src/app/session.ts`, `#present` after `joined`).

## T05 Routing and scaling of Editing

Blocked by T04. Weight S.

Terms: instance, hash of the page, StatefulSet, relay, reconnect, single point of failure, CAP, fault model.

Code: the routing to Editing in `services/gateway/`, `deploy/kubernetes/editing.yaml`, the reconnection in `client/web/src/session.ts`.

Owns:

- `_includes/microservices.md` › State and scaling
- `_includes/adr.md` › ADR-10
- `devops.md` › Deployment › Kubernetes › "A headless Service gives `editing-0` and `editing-1` stable names"

### Decisions

None yet.

### Notes from other threads

None yet.

## T06 Web client

Blocked by T03, T04. Weight L.

Terms: BlockNote, ProseMirror, adapter, cursor, undo, input method, WebSocket, layout, page view.

Code: `client/web/src/` (`editor/`, `session.ts`, `components/`, `routes/`).

Owns:

- `_includes/editing-client.md`, all of it
- `_includes/experiments.md` › Comparing BlockNote, Slate and plain ProseMirror behind one adapter; Headless network and CRDT latency versus browser paint on 500-block pages
- `_includes/testing.md` › Browser tests

### Decisions

None yet.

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
- `_includes/go-services.md` › "Only Account and the gateway import the `token/` package"; **The API gateway**; **Account**

### Decisions

None yet.

### Notes from other threads

None yet.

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

None yet.

### Notes from other threads

None yet.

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

None yet.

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

None yet.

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

None yet.

### Notes from other threads

None yet.

## T12 Tests and acceptance

Blocked by T00. Weight S.

Terms: test level, invariant, acceptance scenario, Gherkin, Godog, coverage, quality gate.

Code: `deploy/compose/tests/`, `docs/_includes/features/`, `tests/`, `scripts/coverage.sh`.

Owns:

- `_includes/testing.md` › the opening paragraph; Invariants; Acceptance scenarios
- `_includes/adr.md` › ADR-12
- `devops.md` › Quality Assurance; Test coverage

### Decisions

None yet.

### Notes from other threads

None yet.

## T13 Process, CI/CD and releases

Blocked by T12. Weight M.

Terms: monorepo, worktree, branch, pull request, ruleset, signed commit, Conventional Commits, CI, CD, workflow, Renovate, SemVer, release, image.

Code: `.github/`, `scripts/`, `.husky/`, `renovate.json`, `package.json`, `go.work`.

Owns:

- `devops.md` › its introduction; Project Structure; VCS & Repo; CI/CD; SemVer and releases

### Decisions

None yet.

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

None yet.

### Notes from other threads

None yet.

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

None yet.

### Notes from other threads

- `_includes/architecture.md` line 40 repeats the failure of an append and the rebuild, told in ADR-02 and Page Block Tree; and "at the same instant" is wrong: the ack goes before the relays (`services/editing/src/app/session-log.ts`, `append`).

## T16 Closing

Blocked by T15. Weight M.

It compares Future works with the `ponytail:` comments of the code (`grep -rn 'ponytail:'`, outside `node_modules/`), each limit in both or in neither, and checks the links and anchors across the report, which the other threads may have broken by cutting text.

Code: every `ponytail:` comment.

Owns:

- `conclusions.md`, all of it

### Decisions

None yet.

### Notes from other threads

- Future works: the deleted characters, the markers and the join points stay in the sequence for good (CRDT package › **The sequence**); no `ponytail:` comment marks it.

- Future works: the client does not show the threads of a joined block on the block that shows its text, as ADR-11 decides (`client/web/src/editor/Margin.tsx`).
