## Testing

The tests of a service follow the boundaries of its [hexagon](design.html#hexagonal-architecture). The unit and integration tests live beside the code they exercise. Go uses `testing`, Editing and the CRDT package use `node:test`, and the web client uses Vitest ([Editing client](#editing-client)).

**Unit tests** exercise the domain objects together. To test an application service in isolation, we keep the domain rules and supply in-memory implementations of the outbound ports. For example, an in-memory session log lets the tests of `EditingSessions` check that Editing appends an edit before acknowledging it. These tests need neither PostgreSQL nor a WebSocket ([Editing service](#editing-service)).

**Integration tests** exercise adapters against real infrastructure. Tests that need PostgreSQL create their own databases, and those that need Kafka create their own topics. A test is skipped if a required variable (`TEST_DATABASE_URL` or `TEST_KAFKA_BROKERS`) is missing. On Linux the [CI jobs](devops.html#cicd) start the servers with Docker Compose. In `services/account/consumer_test.go`, for example, the test publishes Member Removed twice on Kafka and checks in PostgreSQL that Account clears the main workspace of the user who lost it. [Contract tests](#contract-tests) check separately that Membership produces events Account can read.

**End-to-end tests** run against the whole system in Docker Compose. The [acceptance scenarios](#acceptance-scenarios) exercise workspace export and membership through the gateway, the [cross-service cascades](#cross-service-cascades) follow events across consumer restarts, and the [browser tests](#browser-tests) bring the editor and its WebSocket session into the same test.

**Architecture tests** reject forbidden imports. For example, importing an adapter from an application service fails the build in both Go and Editing. [Quality Assurance](devops.html#quality-assurance) explains how CI tests the rules themselves.

### Invariants

Some [quality attributes](analysis.html#quality-attributes) combine an invariant with a timing target. Editing, for instance, has 60 s to recover from a process crash but cannot lose a single acknowledged edit. We test the requirements that must hold in 100 % of cases as invariants. An SLO with an error budget would allow some violations ([Scenarios without an SLO](#scenarios-without-an-slo)).

- **QA-04 — Durability.** The [chaos test](#chaos-test-of-editing) kills an Editing process under [load](#load-generator-and-reference-dataset). After recovery a fresh session must show every acknowledged keystroke. Comparing only the clients that reconnected could miss a loss common to all of them.
- **QA-05 — Convergence.** The [CRDT package](#crdt-package) tests concurrent edits in every delivery order for fixed examples, including splits and joins. In each of 1 000 seeded runs, a property-based test requires every replica to show the same page and each surviving character to appear exactly once. The [browser tests](#browser-tests) match submitted edits to acknowledgements and check that both collaborators see the expected result in Chromium, including when a concurrent deletion hides an edit. The [single-block experiment](#single-block-collaboration-without-yjs) timed ten clients on a prototype. These suites do not establish the 2 s bound for ten clients on the full system.
- **QA-06 — Authorization.** The [authorization matrix](#authorization-matrix) checks each role and operation. For a non-member it compares the responses for a forbidden resource and a missing one, down to the bytes of the body. The test reports a delay over 1 s and fails if the member can still edit after 30 s. The [benchmark](devops.html#runtime-scenario-results) estimates the 99th percentile separately for 50 removals and 50 demotions.
- **QA-07 — Sign-in throttling.** After five failed sign-ins on one account within 15 minutes, the sixth attempt must return 429. Four tests in Account cover different ways this rule could fail.

| Test in `services/account/` | What it checks |
|---|---|
| `internal/domain/sign_in_test.go` | If the oldest of the five failures was 10 minutes ago, the caller must wait 5 minutes. At exactly 15 minutes that failure no longer counts. |
| `internal/app/sign_in_test.go` | Even with the right password on the sixth attempt, the application service refuses it without calling the password verifier. The test counts calls to a fake verifier. |
| `internal/adapters/postgres/sign_in_test.go` | Ten adapters share one database and start concurrent attempts on the same account. Exactly five attempts reach the point where Account can check a password. |
| `main_test.go` | The test sends `POST /v1/sessions` to Account's HTTP handler with PostgreSQL and Argon2id. Five wrong passwords return 401. The sixth attempt with a wrong password and the next with the right one both return 429 with a `Retry-After` of 1 to 900 seconds and no session cookie. |

### Workspace export

Editing's unit tests cover nested blocks, overlapping styles, code fences, escaping and unsafe or duplicate titles. A PostgreSQL test reads a snapshot and the operations committed after it, a page without a snapshot and an empty page. It compares the pages, replica numbers, snapshots and log before and after the request. HTTP tests interrupt a download from either end to check that a deletion cannot yield a complete archive and that cancelling a request stops the reads.

We used the [load generator](#load-generator-and-reference-dataset) with `--pages 1000 --blocks 100000 --shards 1` to test the download through the gateway. We timed the full response, sampled the resident memory of the Editing process every 20 ms, checked every ZIP checksum and matched the file names against the manifest.

On a local Compose instance with PostgreSQL and Kafka on tmpfs, three individual downloads took 8.18, 8.21 and 7.99 s. The largest increase over the resident memory at the start of a request was 3.84 MiB. The process was already warm from seeding the workspace. Two simultaneous exports both stopped at the gateway's 10 s deadline. We raised the deadline for the export alone to 2 minutes to allow for a slower reader or concurrent work.

With fresh Compose images and the longer deadline, three single transfers took 5.94, 5.98 and 5.87 s. Both concurrent downloads finished, in 10.03 and 10.08 s. The peak resident memory of Editing was 424.81 MiB. The largest increase was 3.63 MiB for one download and 4.25 MiB for the pair. All five archives contained the same Markdown, and the 999 relative links reached all 1,000 pages from the root. The storage setup changed between runs, so the times cannot establish a speedup.

A regression test in the gateway uses a service that sends response headers and a first chunk immediately, then delays the rest of the body past the ordinary deadline. The page tree request breaks at that deadline. The export receives both chunks.

### Acceptance scenarios

After every service is ready, the `system` job runs three US-02 export cases and all 18 cases of the eight US-03 scenarios. In US-02 an Admin downloads the ZIP and follows a link to a sub-page another member created. An Editor and a Viewer each get a refusal. Each case registers fresh users and prepares its workspaces through the gateway. The steps check pending invitations, accepted memberships, refused commands, and the effects of role and membership changes on pages, WebSocket edits, discussions and the main workspace stored by Account. [Membership and roles](analysis.html#membership-and-roles) · [ADR-12](design.html#adr-12-godog-runs-the-reports-acceptance-scenarios)

To automate another story, add its ID and step initializer to `TestAcceptance` in `deploy/compose/tests/gherkin/gherkin_test.go`. Register the step patterns and Go functions there. Read values from steps and example rows, reset fixtures for each case and check the results on the running system. Poll for asynchronous effects until a deadline and report the scenario and last observation on failure.

Start the whole system in Compose. Once it is ready, run the suite from the repository root with Go 1.26 or later. [Compose instructions](https://github.com/Bending-Forks/gotion/blob/main/deploy/README.md#the-whole-system-with-docker-compose)

```sh
cd deploy/compose/tests/gherkin
GOWORK=off go test -count=1 -v ./...
```

For a named Compose instance, pass its `COMPOSE_PROJECT_NAME` and set `GOTION_URL` to its published origin. Account's internal query runs from the `web` container in that project. To run one registered feature, add `-run 'TestAcceptance/US-03'`.

### Authorization matrix

`deploy/compose/tests/authorization.test.mjs` checks the table of roles ([Roles](design.html#roles)) against the whole system, through the gateway, in the `system` job of the CI once every service is ready. It signs up an Admin, who gets the first workspace, and members with each role, and runs every operation of the table as each of them: renaming, exporting and deleting a workspace, inviting, changing a role, removing a member and leaving, reading the page tree, setting the metadata of the root page, joining its session and submitting an edit there. A user who is no member gets, on the workspace, the page and a thread of the page, the same status, content type and body, byte for byte, as on ones that do not exist, for those commands and for reading the page tree and reading, opening, commenting and resolving threads, and a session of theirs closes with the same 4403; Discussion answers the threads of their page as those of a page with none. A member removed while their session is open is closed with 4403 and gets nothing after it, and a member made a Viewer has their next edit refused; the test first waits for the member to be in the copy of the roles of Editing, so the change goes through the events, then measures both from the request to Membership, so the wait in its outbox counts. It prints the time and flags it past the 1 s of QA-06, which is a 99th percentile that one sample cannot check, and fails only if the member can still edit after 30 s. The test finds the root page in the page tree, and reads the copy of the roles from the database of Editing with `docker compose exec`, since no API shows it.

### Cross-service cascades

`deploy/compose/tests/cascades.test.mjs` follows the event cascades of [Event delivery](design.html#event-delivery) against the whole system in Docker Compose, through the gateway, in the `system` job of the CI. It shares the gateway, WebSocket and Compose helpers with `authorization.test.mjs` in `deploy/compose/tests/system.mjs`, and the job runs the suite with `--test-concurrency=1`, because stopping and restarting containers would break another test file running against the same instance. For `Workspace Created`, the suite checks that Membership adds the creator as Admin and Editing creates the root page in the page tree (`GET /v1/workspaces/{workspaceId}/pages`). For `Page Deleted`, it builds a branch three levels below the root page beside a sibling branch that stays untouched, leaves each session so Editing writes a snapshot, opens page and block threads, keeps WebSocket sessions open at every level of the branch to delete, and deletes its page block in the root page. Every session on the deleted branch receives `Session Closed` and closes with `1000`, the page tree drops the branch while keeping the root page and the sibling, Editing drops the rows of `pages`, `session_log`, `replicas`, `page_snapshots` and `page_snapshot_parts`, and Discussion deletes all threads and comments of those pages. For `Workspace Deleted`, it creates a workspace with two members who both set it as their main workspace, a pending invitation, three levels of pages with snapshots, and threads on every page, then deletes it: Membership removes members and invitations, Account clears the main workspace of both members, Editing removes the root page, every sub-page, their content and the copy of the roles, and Discussion deletes every thread.

Each consumer service is also stopped with `docker compose stop` and restarted mid-cascade, once the running services have finished their half of the work, before waiting for readiness and the rest of the cascade: Editing and Membership during `Workspace Created`, Discussion during `Page Deleted`, Editing during `Workspace Deleted` (both before `editing-account` reads the deletion and while `editing-pages` is paused mid-tree on a row lock on a descendant page, checking that no sub-page, content row or thread remains after restart), and Account during `Member Removed` (checking that the removed member's main workspace is cleared after Account restarts). While the workspace still exists, the tests read the root page and its sub-pages from the page tree. Once a workspace is deleted, `GET /v1/workspaces/{workspaceId}/pages` answers `404` and `GET /v1/pages/{pageId}/threads` answers an empty list for a non-member, and `GET /v1/directory` hides a deleted workspace even before Account clears `main_workspace_id`, so the tests also query the PostgreSQL databases of the services through `docker compose exec` to confirm that no page, content row, role copy, membership, invitation, main workspace or thread is left behind.

### Browser tests

`deploy/compose/tests/browser/` drives the web client with [Playwright](https://playwright.dev) in Chromium, against the whole system in Docker Compose, in the `system` job of the CI after the cascade tests. Each test registers its users and makes its workspace through the gateway with the helpers of `system.mjs`: an Admin of its own, and the collaborators as Editors or Viewers. It then signs each collaborator in through the sign-in form, in a browser context of its own, and opens the same page. The suites follow the scenarios of US-08 in [Real-time collaboration](analysis.html#real-time-collaboration) and the convergence of QA-05 ([Data Consistency](analysis.html#data-consistency)) where only a browser can show them: the editor of BlockNote, the adapter and the session in a real page, with real keys, clipboard and input method.

The workspace export test creates two pages named *Notes* and an empty page below one of them. It downloads the ZIP in Settings, extracts the files, checks the text and follows the relative links offline. An Editor sees no download button and receives 403 on a direct request. The authorization matrix also checks that exporting another workspace leaves the main workspace unchanged and an open session can still submit an edit.

Playwright sits on the WebSocket of each session (`routeWebSocket`), between the page and the gateway, so a test can control the network of a client without touching the client:

- it can hold what Editing sends to a client and release it later. The edits two clients make while both are held are concurrent: neither saw the other's before making its own, and Editing orders them on its own, as with two users typing at the same moment far apart;
- it can drop what a client sends, so its edits never reach Editing and have no ack;
- it can cut the connection, as a network failure would, and refuse every new one until it is restored.

It also records the messages each client exchanges with Editing. When the clients converge, the tests wait for Editing to acknowledge every operation each client submitted, and fail if it refuses one. That includes the edits whose effect the merge cancels, since the scenario asks for them to be acknowledged. When the outcome alone cannot show an edit, as with an edit to a block the other client deleted, each client first has to show its own edits and submit them to Editing while everything Editing sends back is held. The tests match an operation to its ack by its identity and its page, since an identity is unique only within its page.

The tests check that:

- two collaborators see each other's avatar, and one no longer sees the other once the other leaves the page; what both type in the same block at once is kept on both sides; and each measure the two browsers send, `render`, `ack`, `remoteRender` and `interactive` ([Application Metrics](design.html#observability)), reaches the histogram `editing_client_seconds` of Editing, no more and no fewer, counted from the requests of each browser since it opened the page, once both have sent every kind;
- concurrent changes to the same blocks end the same for both: an edit to a block the other deleted has no effect, of two changes of type of the same block the one with the greater identity wins on both sides, of two moves of it one wins, the same one on both sides, a change of type of a block the other joined has no effect, and a move of it moves only the blocks nested in it;
- the four examples of the scenario on divided and joined blocks end with the blocks it gives;
- a Viewer sees the edits of an Editor, and what the Viewer types changes nothing on either side;
- a client whose connection is cut shows that the page is read-only and accepts no input while the other collaborator keeps editing; once the connection is back it rejoins, resubmits the edits Editing never received, and both clients show the same page with the edits of both;
- the cursor of a collaborator stays between the same characters, and a selection on the same text, while the other types before them, and the editor keeps the focus;
- undo takes back what the user typed and leaves what the other typed in the same block and in another one;
- a paste of two paragraphs in the middle of a block divides it, while the other collaborator types at its end, after the cursor of the paste;
- a composition of an input method, made through `Input.imeSetComposition` of the DevTools protocol of Chromium, goes on while the other collaborator types in its block: the remote text reaches the page but does not show until the composition ends, the composition starts and ends once, and both clients end with the composed text once and the remote text;
- in the root page of a new workspace, a page block inserted from the slash menu opens nothing while the ack of Editing is held, neither the address nor a session of the sub-page, and opens its sub-page once the ack is released; the sidebar then opens the root page and the sub-page again, with what was typed there;
- a page block copied with the keys of the browser pastes as a link to its sub-page, a page block cut and pasted further down moves there, no toolbar shows over a selected page block, and Backspace on one asks first: if declined the page block stays, if confirmed it goes, and Editing refuses nothing.

The tests run one at a time: the measures of Editing count the clients of the whole system, and two tests at once would also slow each other down on a small runner. For the same reason, nobody else can have a page open on the instance they run against. Start the system as in [Acceptance scenarios](#acceptance-scenarios), then, from the repository root after `npm ci`, download the browser once with `npx playwright install chromium` (add `--with-deps` on Debian and Ubuntu for its system libraries; the CI downloads only the headless shell with `--only-shell`, since it needs no window) and run the suites from `deploy/compose`:

```sh
cd deploy/compose
GOTION_URL=http://localhost:8080 npx playwright test -c tests/browser
```

For a named Compose instance, pass its `COMPOSE_PROJECT_NAME`, since the tests read the metrics of Editing from the `web` container of that project, and set `GOTION_URL` to its published origin. A failed test keeps its trace in `deploy/compose/tests/browser/test-results/`, which `npx playwright show-trace` opens, and the CI uploads it as the artifact `browser-traces`.

### Load generator and reference dataset

`tests/load/` populates a clean deployment through the API gateway with a deterministic workspace (defaulting to 50 members, 10 000 pages and 1 000 000 blocks, and scaled to 50 members, 1 000 pages and 100 000 blocks for the reference benchmark on `kind` so `editing-db` fits inside its `1Gi` volume) and runs repeatable collaborative editing sessions over WebSocket from a seed, for the chaos test of QA-04 and the runtime benchmark of QA-01 to QA-04. Everything runs on Node.js 24 with `@gotion/crdt` and `client/web/src/session.ts`, so simulated collaborators share the client's real protocol framing, liveness ping and deadline (5 s / 10 s), exponential backoff with full jitter up to 10 s (ADR-10), in-flight windowing and rejoin with resend of unacknowledged operations.

Every random choice comes from a SHA-256-seeded `xoshiro128**` generator (`tests/load/prng.ts`) with named forked streams per phase, page and editor. `tests/load/plan.ts` plans the 50 members (member 0 as Admin, then Editors and Viewers, each with a seed-tagged email address so separate seeds do not collide on Account) and a balanced breadth-first page tree with at most 10 sub-pages per parent, so opening a parent page never triggers thousands of sub-page lookups in Editing. Ten leaf pages are designated as hot pages of 500 blocks each (the page size of QA-01, QA-02 and QA-03) and receive deterministic UUIDs split evenly across the Editing shards under the 32-bit FNV-1a hash of the gateway and Editing (ADR-10), while the remaining content blocks are distributed across the other pages so the total across content blocks and page blocks equals 1 000 000.

`tests/load/seeder.ts` populates the deployment strictly through the public HTTP and WebSocket routes: it registers and signs in all 50 accounts with bounded concurrency (2 at a time, matching Account's Argon2id semaphore), creates the workspace as member 0, waits for Membership to assign Admin and Editing to create the root page, onboards the other 49 members through `POST /v1/workspaces/{workspaceId}/invitations` and `POST /v1/workspaces/{workspaceId}/invitations/{inviteeId}/accept` (US-03), waits until Editing answers the workspace page tree for every invited member while only the root page exists, and populates pages level by level so every child sub-page exists as soon as its parent's page block is acknowledged. A page counts as seeded only once Editing acknowledges every operation submitted for it (failing on any refusal or dropped unacknowledged operation), and the seeder writes a JSON manifest holding the workspace, member credentials, page tree and hot pages with their shard ordinals.

`tests/load/workload.ts` opens concurrent collaborators on one or more target pages (by default 5 editors on a 500-block hot page, as in QA-02) in either `mixed` mode (text insertion, text deletion, marks, new content blocks and block updates, leaving page blocks intact) or single-character `keystroke` mode (QA-01). Each editor generates its operations against an isolated shadow `Replica` initialized from the page's starting snapshot, so its operation sequence, anchors and counters stay identical for a given seed regardless of when remote relays arrive. It records per-operation acknowledgement records, lifecycle reconnect timestamps, millisecond percentiles (p50, p95, p99) for cold WebSocket join, server acknowledgement, end-to-end send-to-remote-apply, a client-side ack-to-remote-apply arrival delta, and headless `Session` timings (`localApply`, `ack`, `remoteApplyWithRtt` using the single-clock RTT sum of Application Metrics, and `joinReady`, all without browser paint). When `--send-measures` is enabled, it forwards only `ack` to `POST /v1/pages/{pageId}/measures` so browser paint histograms (`render`, `remoteRender`, `interactive`) stay unpolluted by headless runs. After draining and waiting for any resumed rejoin to finish replaying missed operations, it checks cross-replica convergence. `tests/load/cli.ts` exposes the `plan`, `seed`, `load` and `run` subcommands (`deploy/README.md`), and `tests/load.test.mjs` covers the planner, CRDT operation validity against `Replica` and `PageBlockTree`, seed repeatability under different relay schedules, 5-editor convergence on a 500-block page, restart recovery with zero loss of acknowledged edits, resumed rejoin catch-up, cleanup on partial join failure, headless measure filtering and piped CLI JSON output in the `test` job of the CI.

### Chaos test of Editing

The `kubernetes` CI job runs `deploy/kubernetes/tests/chaos.test.mjs` on kind to check durability and availability after a process crash (QA-04, [ADR-02](design.html#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log), [ADR-10](design.html#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)). The test reaches the gateway through a temporary NodePort because broken connections would stop `kubectl port-forward`. Set `CHAOS_SEED` to repeat a run on a clean cluster.

The [load generator](#load-generator-and-reference-dataset) assigns two 500-block pages to each instance. Three editors per page type four characters per second each. Once every editor has at least five acknowledgements, the test sends `SIGSTOP` to the process in `editing-0`. It waits for every editor on that instance to have an edit in flight, then sends `SIGKILL`. Both signals come from the kind node, outside the container's PID namespace. The kubelet restarts the container in the same pod.

- **Recovery.** Within 60 s of the kill, every affected editor must receive an ack for a new edit typed after rejoining. Acks from replay do not count.
- **Availability.** While `editing-0` is down, each page on `editing-1` must accept and acknowledge a new edit. The gap between acks must stay below 20 keystroke intervals per page (about 1.67 s). No editor on that instance may reconnect, and its pod must keep its identity and restart count.
- **Convergence.** On each affected page, at least one edit in flight at the crash must get an ack afterwards. Editors keep typing for five seconds after recovery. The test then drains pending edits and checks that replicas agree and no edit was refused or dropped.
- **Durability.** A fresh client opens each page and checks every acknowledged character by ID and value, the final `seq` and the full page state against the editors' replicas.

The [recovery experiment](#crash-recovery-before-and-after-seeding-the-workspace) measures detection and restart from the kill, so the intervals overlap. Detection ends when the last affected editor notices the disconnect. Restart includes replay and ends at observed readiness. Client rejoin runs from then until the last editor rejoins. Node failures, partitions and repeated crashes fall outside this test. Waiting for the old pod to terminate or for kubelet backoff can exceed 60 s.

Early runs exposed a DNS loop. While `editing-0` was down, a search domain resolved its short name to `127.0.0.1`. The gateway forwarded requests to itself until it ran out of memory, taking both instances' pages offline. Absolute names in `EDITING_INSTANCES`, such as `editing-0.editing.gotion.svc.cluster.local.` with the final dot, prevent that fallback. Clients get HTTP 502 and retry.

### Contract tests

Every relation of the [Context Map](design.html#context-map) has consumer-driven contract tests, and so do the two queries of the gateway's [API Composition](design.html#api-composition). A contract is a concrete example of one interaction: an event as the consumer reads it, or a request with the response it expects. The consumer writes it, in the `api/contracts/<consumer>/` folder of the provider, next to the OpenAPI or AsyncAPI specification it refers to.

The provider still owns the schema: it is its published language. The example holds only the fields the consumer reads, and the provider must publish a message that contains it and validates against that schema, so a consumer cannot invent a field. When a consumer needs a field the provider does not publish, it asks the provider to add it as an optional field, a compatible change ([Contracts](design.html#contracts)), and then adds it to its example. Discussion, for instance, reads only the identity of the deleted page from Page Deleted, besides the envelope that its router reads before the body:

```text
services/editing/api/
├── asyncapi.yaml
├── events/
│   └── page-deleted.v1.json
└── contracts/
    └── discussion/
        └── page-deleted.json
```

```json
{
  "eventId": "b87f0b77-2039-4e60-b0f0-e7ccbb649e29",
  "type": "PageDeleted",
  "version": 1,
  "aggregateId": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "occurredAt": "2026-12-01T09:30:00Z",
  "data": {
    "pageId": "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
  }
}
```

A query example holds the request, with its method and its path, query string included, and the answer the consumer expects, with its status and the fields of the body it reads. An answer the consumer tells apart by its status is an example of its own: Account and Editing keep, next to the role of a member, the 404 that Membership gives for a user who is not one, the gateway the 404 of a member Account does not know, whose workspaces then have none as the main one, Membership the 404 of an address nobody registered, which refuses the invitation, and Discussion the 404 of a page Editing does not have.

Each example is used twice:

- **In the tests of the provider**, as the expected output. Each provider has one test that runs a scenario publishing each of its events, then checks every example in its `api/contracts/` against them: the Go services read the events from their outbox, and Editing takes them from the adapter of its producer. Every event of the type and version of an example must validate against the envelope and the schema of its body, and one of them must contain the example; no two events of the scenario may share an identifier, since a consumer applies each one once. For a query, the test replays the request on the handler in memory (`httptest` in Go, `fastify.inject` in Editing), over a database seeded with the data of the examples; the response must have the status of the example, validate against the schema of that answer in the OpenAPI specification of the provider, and contain the body of the example, as `application/json`, or as `application/problem+json` for an error, the media types the generated clients check.
- **In the tests of the consumer**, as the input. An event goes through the handlers the consumer registers on its router, for the type and the version of the event. Account, Membership and Editing send it through a real Kafka, as their consumer tests already do; Discussion and Notification hand the record to the router of the chassis, which applies it as if it had read it from Kafka. A conformist checks that its application service receives the identities of the example; a consumer with an anticorruption layer checks the translated value instead, so Editing checks that a role of Membership becomes "may read" or "may also change", and Notification that Member Invited becomes an invitation `Subject`. For a query, the example serves as a stub of the provider for the HTTP client adapter, and the stub answers only the method and the path of the example.

A message contains an example when it holds each field of the example with the same value. Its other fields are ignored, and an array must hold as many items as the example, each containing the item at the same place. The examples share a few identities, Alice, Bob, Carol, two workspaces and a page, which the scenarios of the providers seed, and each of them matches only itself. Any other identity in an example stands for one the provider draws, such as the identifier of an event or the identity of a new workspace: it matches any UUID, but the same one wherever the example repeats it, so the `aggregateId` of the envelope and the identity of the aggregate in the body must agree, and two identities of the example cannot be one in the message. A time stands for any date-time. The test therefore checks the name, presence and type of each field a consumer reads, and the value of the others, such as a role or the member a role belongs to.

Removing or renaming a field that no consumer reads passes; removing or renaming one that a consumer reads fails in the pull request of the provider, and the path of the example names the consumer to agree the change with. Since the provider and the consumer may be written in different languages, this is the check that [ADR-04](design.html#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go) requires.

The tests need a JSON Schema validator in each runtime, `santhosh-tekuri/jsonschema` in Go and `ajv` in Editing, and a few lines that match an example inside a message, in the `contracttest` package of the Go chassis and in `contract-fixture.ts` of Editing. Pact would run the same checks, with its own DSL in both languages and a native library to install in the CI of Go; its broker pays off when the provider and its consumers are released from separate repositories, which [ADR-08](design.html#adr-08-contracts-are-json-schema-with-no-schema-registry) excludes. Validating each message against the schema alone would not say which fields a consumer reads.
