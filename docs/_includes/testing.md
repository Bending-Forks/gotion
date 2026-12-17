## Testing

Unit and integration tests follow the [hexagon](design.html#hexagonal-architecture) and live alongside the code. Go uses `testing`, Editing and the CRDT use `node:test`, and the [web client](#editing-client) uses Vitest.

**Unit tests** exercise domain rules with substitutes for outbound adapters. An in-memory log lets [Editing](#editing-service) tests verify that `EditingSessions` appends an edit before acknowledging it.

**Integration tests** use isolated PostgreSQL databases and Kafka topics. [Linux CI](devops.html#cicd) starts both servers with Compose. Tests skip if a required variable (`TEST_DATABASE_URL` or `TEST_KAFKA_BROKERS`) is missing. `services/account/consumer_test.go` publishes Member Removed twice and checks that Account clears the user's main workspace. [Contract tests](#contract-tests) check that Account can read Membership's events.

**End-to-end tests** run in Compose. They check [exports and membership](#acceptance-scenarios), [event delivery across consumer restarts](#cross-service-cascades) and [browser collaboration](#browser-tests).

**Architecture tests** fail the build if an application service imports an adapter in Go or Editing. [Quality Assurance](devops.html#quality-assurance) explains how CI tests the rules.

### Invariants

Some [quality attributes](analysis.html#quality-attributes) pair a deadline with an invariant. An invariant allows [no error budget](#scenarios-without-an-slo).

- **QA-04 — Durability.** The [chaos test](#chaos-test-of-editing) kills one Editing process under [load](#load-generator-and-reference-dataset). Editing must recover within 60 s. A fresh session must show every acknowledged keystroke, since reconnecting clients could all miss the same edit.
- **QA-05 — Convergence.** [CRDT tests](#crdt-package) try every delivery order for fixed examples, including splits and joins. In 1 000 seeded runs, replicas must agree and retain each surviving character exactly once. [Chromium tests](#browser-tests) check acknowledgements and both collaborators' views after concurrent edits and deletions. We timed convergence for ten clients on a [single-block prototype](#single-block-collaboration-without-yjs). The 2 s bound for ten clients remains unverified on the full system.
- **QA-06 — Authorization.** The [matrix](#authorization-matrix) checks permissions by role. For non-members, forbidden and missing resources must return the same status, content type and body. The test flags revocation delays over 1 s and fails if editing remains possible after 30 s. The [benchmark](devops.html#runtime-scenario-results) estimates p99 separately for 50 removals and 50 demotions.
- **QA-07 — Sign-in throttling.** After five failures on one account within 15 minutes, the sixth attempt must return 429.

| Test in `services/account/` | What it checks |
|---|---|
| `internal/domain/sign_in_test.go` | The oldest failure expires after 15 minutes. If it occurred 10 minutes ago, the caller must wait 5 more. |
| `internal/app/sign_in_test.go` | Account rejects the sixth attempt without checking the password, even if correct. |
| `internal/adapters/postgres/sign_in_test.go` | Ten adapters start concurrent attempts on one account. Exactly five may proceed to password verification. |
| `main_test.go` | With PostgreSQL and Argon2id, `POST /v1/sessions` returns 401 five times, then 429 for both wrong and correct passwords, with `Retry-After` (1 to 900 s) and no cookie. |

### Workspace export

Editing's unit tests cover nested blocks, overlapping styles, code fences, escaping and unsafe or duplicate titles. A PostgreSQL test reads a snapshot and the operations committed after it, a page without a snapshot and an empty page. It compares the pages, replica numbers, snapshots and log before and after the request. HTTP tests interrupt a download from either end to check that a deletion cannot yield a complete archive and that cancelling a request stops the reads.

We used the [load generator](#load-generator-and-reference-dataset) with `--pages 1000 --blocks 100000 --shards 1` to test the download through the gateway. We timed the full response, sampled the resident memory of the Editing process every 20 ms, checked every ZIP checksum and matched the file names against the manifest.

On a local Compose instance with PostgreSQL and Kafka on tmpfs, three individual downloads took 8.18, 8.21 and 7.99 s. The largest increase over the resident memory at the start of a request was 3.84 MiB. The process was already warm from seeding the workspace. Two simultaneous exports both stopped at the gateway's 10 s deadline. We raised the deadline for the export alone to 2 minutes to allow for a slower reader or concurrent work.

With fresh Compose images and the longer deadline, three single transfers took 5.94, 5.98 and 5.87 s. Both concurrent downloads finished, in 10.03 and 10.08 s. The peak resident memory of Editing was 424.81 MiB. The largest increase was 3.63 MiB for one download and 4.25 MiB for the pair. All five archives contained the same Markdown, and the 999 relative links reached all 1,000 pages from the root. The storage setup changed between runs, so the times cannot establish a speedup.

A regression test in the gateway uses a service that sends response headers and a first chunk immediately, then delays the rest of the body past the ordinary deadline. The page tree request breaks at that deadline. The export receives both chunks.

### Acceptance scenarios

After Compose reports readiness, the `system` job runs [Godog](design.html#adr-12-godog-runs-the-reports-acceptance-scenarios) with fresh users and workspaces per case.

- **US-02** covers three export requests. An Admin follows a link in the ZIP to another member's sub-page. Neither an Editor nor a Viewer can export.
- **[US-03](analysis.html#membership-and-roles)** covers all 18 cases in eight scenarios. They check invitations, role changes and membership restrictions across pages, WebSocket edits, discussions and Account's main workspace.

To automate a story, register its ID and step initializer in `TestAcceptance` (`deploy/compose/tests/gherkin/gherkin_test.go`). Bind patterns to Go functions and read values from steps and examples. Reset fixtures per case and poll for asynchronous effects until a deadline. Report the scenario and last observation on failure.

The suite requires Go 1.26 or later. Once [Compose](https://github.com/Bending-Forks/gotion/blob/main/deploy/README.md#the-whole-system-with-docker-compose) is ready, run these commands from the repository root.

```sh
cd deploy/compose/tests/gherkin
GOWORK=off go test -count=1 -v ./...
```

For a named instance, set `COMPOSE_PROJECT_NAME` and point `GOTION_URL` to its published origin. The `web` container queries Account internally. Add `-run 'TestAcceptance/US-03'` to select one feature.

### Authorization matrix

`deploy/compose/tests/authorization.test.mjs` checks the table of roles ([Roles](design.html#roles)) against the whole system, through the gateway, in the `system` job of the CI once every service is ready. It signs up an Admin, who gets the first workspace, and members with each role, and runs every operation of the table as each of them: renaming, exporting and deleting a workspace, inviting, changing a role, removing a member and leaving, reading the page tree, setting the metadata of the root page, joining its session and submitting an edit there. A user who is no member gets, on the workspace, the page and a thread of the page, the same status, content type and body, byte for byte, as on ones that do not exist, for those commands and for reading the page tree and reading, opening, commenting and resolving threads, and a session of theirs closes with the same 4403; Discussion answers the threads of their page as those of a page with none. A member removed while their session is open is closed with 4403 and gets nothing after it, and a member made a Viewer has their next edit refused; the test first waits for the member to be in the copy of the roles of Editing, so the change goes through the events, then measures both from the request to Membership, so the wait in its outbox counts. It prints the time and flags it past the 1 s of QA-06, which is a 99th percentile that one sample cannot check, and fails only if the member can still edit after 30 s. The test finds the root page in the page tree, and reads the copy of the roles from the database of Editing with `docker compose exec`, since no API shows it.

### Cross-service cascades

The [system job](devops.html#continuous-integration) runs `deploy/compose/tests/cascades.test.mjs` through the gateway. It runs test files serially because these tests stop and restart containers. They check three [cascades](design.html#event-delivery).

- **Workspace Created.** Membership makes the creator an Admin and Editing creates one root page. Each service must catch up after a separate interruption.
- **Page Deleted.** Deleting a page block removes three levels of descendants and leaves a sibling intact. Open sessions receive Session Closed and close with code 1000. Editing drops pages, logs, replica records and snapshots. Discussion removes page and block threads, even if it was offline during deletion.
- **Workspace Deleted.** Two members lose their main workspace. Membership removes members and a pending invitation. Editing removes the tree, content and role copies, and Discussion removes the threads.

A 404 or an empty directory can hide stale data, so the tests also query each service's PostgreSQL database. They stop Editing both before it reads Workspace Deleted and while a row lock blocks deletion of a descendant. After restart they check that the cascade finished. A separate test stops Account during Member Removed and verifies that it clears the lost main workspace on restart.

### Browser tests

The `system` CI job starts Gotion with Docker Compose, waits for readiness and runs `deploy/compose/tests/browser/` after the cascade tests. [Playwright](https://playwright.dev) exercises BlockNote, the adapter and the session in Chromium using the keyboard, clipboard and input method. Tests create users and workspaces through the gateway with `system.mjs`. Collaborators sign in through the form in separate browser contexts.

For [US-08](analysis.html#real-time-collaboration), `routeWebSocket` holds replies until both clients have displayed and submitted their edits without seeing each other's changes. The test matches every submission to an acknowledgement or replay by page and operation ID, even when a concurrent deletion hides the edit. A refusal fails the test. Checking the final views alone could mistake a lost edit on both clients for [convergence (QA-05)](analysis.html#data-consistency). Playwright can also drop outgoing edits and block reconnection.

- **Collaboration.** Avatars disappear when users leave. Both clients retain text typed concurrently in one block. Each [browser measurement](design.html#observability) reaches `editing_client_seconds` exactly once.
- **Convergence.** Both clients agree on competing moves. For competing type changes, the greater operation ID wins. Edits to deleted blocks and type changes to joined blocks have no visible effect. Moving a joined block moves only its children. Tests cover all four US-08 split and join examples.
- **Roles.** A Viewer sees an Editor's changes and cannot edit.
- **Reconnection.** One client becomes read-only while the other keeps editing. When Editing resumes the session, the client resends lost edits and both clients converge.
- **Editing.** The cursor, selection and focus stay in place when a collaborator types before them. Undo removes the local insertion and keeps the collaborator's separate edits. Pasting two paragraphs splits a block while a peer types after the cursor.
- **Input methods.** The test starts composition with the DevTools command `Input.imeSetComposition`. Incoming text appears when composition ends.
- **Sub-pages.** A new page block opens its sub-page only after acknowledgement. Copying and pasting creates a link, while cutting and pasting moves the block. Selecting it shows no toolbar, and Backspace asks for confirmation.
- **Export.** An Admin downloads the ZIP from Settings and follows relative links offline between pages with identical titles. An Editor sees no download button and receives 403 on a direct request.

Run tests serially on an isolated instance. Editing counts all clients' measurements, and parallel tests compete for resources on small runners. Start the system as in [Acceptance scenarios](#acceptance-scenarios). From the repository root, run `npm ci` and install Chromium once with `npx playwright install chromium`. Add `--with-deps` on Debian or Ubuntu. CI uses `--only-shell`.

```sh
cd deploy/compose
GOTION_URL=http://localhost:8080 npx playwright test -c tests/browser
```

For a named Compose instance, set `COMPOSE_PROJECT_NAME` so the tests read Editing's metrics through the correct `web` container. Set `GOTION_URL` to the instance's origin. On failure, Playwright saves a trace in `deploy/compose/tests/browser/test-results/`. Open it with `npx playwright show-trace`. CI uploads traces as `browser-traces`.

### Load generator and reference dataset

`tests/load/` drives the public HTTP and WebSocket APIs through the gateway. Its Node.js 24 collaborators use the web client's [session](#editing-client) and CRDT, including reconnect and replay.

A seed determines the workspace and workload. The defaults are 50 members, 10 000 pages and 1 000 000 blocks. The [smaller benchmark](#workspace-sizing-and-seeding-footprint) keeps all members and ten 500-block leaf pages balanced across Editing instances. Once invitees can see the root, the seeder fills the tree level by level, verifies every ack and saves credentials and page assignments in a manifest.

By default, five editors per page each target two edits per second. Each generates single characters or mixed edits on a private copy so relay order cannot change the seeded sequence. Once replay finishes and pending edits settle, the generator checks convergence.

The generator reports p50, p95 and p99 for joins, acks and propagation without browser paint. `--send-measures` forwards only ack timings. CI runs [tests](https://github.com/Bending-Forks/gotion/blob/main/tests/load.test.mjs) for repeatability, convergence and recovery.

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

Each relation in the [Context Map](design.html#context-map) has consumer-driven tests. The gateway also tests the three queries it uses to [compose the directory](design.html#api-composition) from two services. A consumer records the fields it relies on in the provider's `api/contracts/<consumer>/`. The provider owns the [schema](design.html#contracts).

For example, `services/editing/api/contracts/discussion/page-deleted.json` gives Discussion the ID of the page whose threads it must delete. Its router reads the envelope.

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

The same example serves two purposes.

1. **Expected output for the provider.** Go tests read events from the outbox. Editing captures them at its publisher adapter. Each scenario checks that event IDs are unique. Every event of the example's type and version must satisfy the envelope and body schemas, and at least one must contain the example.
2. **Input for the consumer.** Account, Membership and Editing send examples through Kafka. Discussion and Notification deliver them directly to the Go router. A conformist such as Discussion checks the IDs reaching its application service. An anticorruption layer checks the translation, such as Membership roles into Editing permissions or an invitation into Notification's `Subject`.

For HTTP, the example pairs a method and path, including the query string, with an expected status and response fields. Distinct outcomes have separate examples. A 404 from Membership means the user has no role, while a 404 for the main workspace means Account does not know the user. Consumer tests serve these responses to the real HTTP client adapter.

Go providers replay requests with `httptest` against a seeded database and validate responses against OpenAPI. Editing uses `fastify.inject` and an in-memory page lookup. It checks the status, media type, example fields and presence of a string title on errors. Its JSON Schema validation covers events.

Both matchers allow extra object fields but require arrays of the same length and order. Seeded IDs must match exactly. Generated UUIDs can vary, but a repeated placeholder must bind to the same ID and distinct placeholders must stay distinct. A timestamp stands for any valid date-time.

These checks pair `contracttest` and `santhosh-tekuri/jsonschema` in Go with `contract-fixture.ts` and `ajv` in Editing. A schema alone cannot tell which consumer needs a field. A failing example names that consumer. Keeping examples beside the provider lets one pull request test both sides without a separate contract broker.
