# Editing

- From the root of the repository: `npm run build -w services/editing` checks the types with `tsc`, `npm test -w services/editing` runs the tests, `npm start -w services/editing` starts the service, and `docker build -f services/editing/Dockerfile .` builds its image, which runs the same sources on the official Node.js image. The tests of the PostgreSQL adapter need `TEST_DATABASE_URL`, a server where they may create and drop databases, such as the `editing-db` of `compose.yaml` (`postgres://editing:editing@localhost:5435/editing`), and are skipped without it. Those of the Kafka adapters also need `TEST_KAFKA_BROKERS`, brokers where they may create and delete topics, such as the `kafka` of `compose.yaml` (`localhost:9094`), and are skipped without either.
- How each part works, and why, is in *Editing service* of `docs/implementation.md`: read the part you change there first, and update it in the same change.
- `@confluentinc/kafka-javascript` is a native binding, with prebuilt binaries up to Node.js 24, the version of the project (`.nvmrc`, `engines`); on a later Node.js npm compiles it, which needs a C and C++ toolchain and can fail. Use Node.js 24.
- Node.js runs the TypeScript sources as they are, stripping the types: only erasable syntax (no `enum`, `namespace` or parameter properties), relative imports end in `.ts`, and type-only imports use `import type`. `tsc` enforces it.
- Tests use `node:test` and `node:assert/strict`, in `*.test.ts` files next to the code they test. They share their fixtures: the ports of the session in memory in `src/app/session-fixture.ts`, the databases in `src/adapters/database-fixture.ts`, the topics in `src/adapters/kafka-fixture.ts`, a proxy that cuts the network without closing anything in `src/adapters/proxy-fixture.ts`, and the examples of the contracts in `src/adapters/contract-fixture.ts`. `scripts/coverage.sh` leaves the `*-fixture.ts` files out of the coverage (README, *Development environment*), so a new fixture takes such a name.
- The chassis is Fastify with its plugins and the libraries of the table in *Editing service* (ADR-07), not a framework and not written from scratch. They are imported only in `src/adapters/` and `src/main.ts`: `npm run lint` fails on a library or a `node:` module imported by `src/domain/` or `src/app/` outside their tests.
- The session log and the repositories (`src/app/session-log.ts`, `src/app/page-repository.ts`, `src/adapters/*-store.ts`, `src/adapters/postgres.ts`) import no type of block: `npm run lint` fails if they import a member of `BlockContent`, so a new type of block is added without changing them or the schema of the database. The lint does not see a comparison with the tag of a type: the Log store compares with `pageBlock` to claim its sub-page, as the rules of the Page Block Tree ask, and a new case of that kind is a decision of the design. A new store keeps the name `*-store.ts`, or the rule in `eslint.config.mjs` does not reach it.
- `npm run generate -w services/editing` runs `generate.mjs`, which writes the types of the events of `api/events/`, and of the envelope of `api/envelope.schema.json` at the root of the repository, into `src/adapters/events/`; those of the events Editing consumes, which it lists by name, from the `api/events/` of Account and Membership into the folder of their consumer, `src/adapters/account-events/` and `src/adapters/membership-events/`; and those of the OpenAPI specification of Membership into `src/adapters/membership-api.ts`. Run it after changing one of those sources, and never edit those files by hand. It deletes only the files `json-schema-to-typescript` generated, so the code written by hand next to them stays; ESLint skips the generated files.
- Page Deleted and Block Deleted are published straight to Kafka, with no outbox (ADR-05). The append to the session log commits before the ack (ADR-06). A policy that publishes while it handles an event waits for Kafka's ack before the event is recorded as applied (on Workspace Deleted from inside the transaction of the event), so that a stop before then repeats the event instead of losing it; that is why `src/main.ts` closes the consumers and the producer together.
- The roles are a local copy kept from the events of Membership; Membership is asked only when the copy has no row (ADR-03). The consumer of those events, `src/adapters/membership-events/`, is the only folder that may import their types: `npm run lint` checks it by the names of the schemas in `services/membership/api/events/`.
- `instanceOf` in `src/app/session.ts` tells the pages of this instance with the hash the gateway routes them by, the 32-bit FNV-1a of the id in lower case modulo the instances: both `replay` at start and `join` check it (`join` closes a page of another instance as unavailable, 4503), so a change to one is a change to both.

## State

- The chassis is wired in `src/main.ts`: the configuration from `DATABASE_URL`, `KAFKA_BROKERS`, `MEMBERSHIP_URL`, `PORT`, `LOG_LEVEL`, `EDITING_INSTANCES` and `HOSTNAME`, the logs, `/health/live`, `/health/ready` (the database, Kafka and the replay at start), `/metrics` and the migrations at start.

- `api/` has the OpenAPI specification, with Set title, icon, cover, the measures of the client, the page tree of a workspace and the workspace of a page, and the AsyncAPI specification, with Page Deleted and Block Deleted.

- The domain has the Page aggregate (`src/domain/page.ts`), the Page Block Tree with the compaction of its operations for the snapshots (`src/domain/page-block-tree.ts`) and the Real-time Editing Session (`src/domain/session.ts`).

- The session log, the numbers of the replicas and the snapshots are in PostgreSQL, behind the ports of `src/app/session-log.ts`, in `src/adapters/log-store.ts`, `replica-store.ts` and `snapshot-store.ts`; the snapshots are written on a pool of connections of their own.

- `EditingSessions` (`src/app/session.ts`) runs Join session, Submit edit and Leave session in one queue per page, answers a first Join session from the last snapshot of the page and the log after it, sends the presence, writes the snapshot of a page every `SNAPSHOT_EVERY` operations and when the page leaves memory, and at start replays the pages of this instance whose log goes past their snapshot, holding Join session until it ends. The WebSocket adapter (`src/adapters/websocket.ts`) serves it at `/v1/pages/{pageId}/session`.

- Session Closed: `pageDeleted` of `EditingSessions` closes the session of a deleted page, which the `NOTIFY` of `src/adapters/session-exits.ts` brings to every instance, and the WebSocket adapter sends Session Closed and then closes with 1000.

- The sub-pages follow their page blocks through the policies of `src/app/sub-page.ts`, which the session calls.

- The pages are in `src/adapters/page-store.ts`. The policies of `src/app/root-page.ts` create and delete the root page on Workspace Created and Workspace Deleted, which the consumer of `src/adapters/account-events/` hands them.

- The policy of `src/app/page-deleted.ts` takes the deletion of a page to its sub-pages, found by their parent in `pages`, its session and its content, on the Page Deleted that the consumer of `src/adapters/editing-events.ts` reads from the topic of Editing itself.

- The copy of the roles is in place: the table `accesses`, `AccessLookupService` and the policy `KeepAccesses` (`src/app/access.ts`), the roles adapter (`src/adapters/roles.ts`), the query to Membership behind a circuit breaker (`src/adapters/membership.ts`) and the consumer of its events (`src/adapters/membership-events/`). A member who loses the access leaves the sessions of the workspace on every instance, through the `NOTIFY` of `src/adapters/session-exits.ts`.

- `src/adapters/kafka.ts` has the producer, which publishes Page Deleted and Block Deleted, and the consumers, which apply each event once.

- The REST API (`src/adapters/rest.ts`) serves Set title, icon, cover, the page tree of a workspace (`src/app/page-tree.ts`), the measures of the client and `GET /internal/v1/pages/{pageId}/workspace` for Discussion (`src/app/page-workspace.ts`).

- The metrics of the acks, the replays, the copy of the roles, the start and the measures of the client are in `src/adapters/metrics.ts`; `src/adapters/client-measures.test.ts` runs the session and the measure sender of the web client against the WebSocket adapter and the REST API and finds the times on `/metrics`, and `src/adapters/page-open.test.ts` times the open of a page of 500 blocks from PostgreSQL.

- The image is `Dockerfile` in this folder, and reaches ready against PostgreSQL and Kafka.

- The contract tests check Page Deleted and Block Deleted against the examples of Discussion, and send the query examples of Discussion to the REST API (`src/adapters/contracts.test.ts`); the tests of the consumers and of `src/adapters/membership.ts` check what Editing expects of Account and Membership.
