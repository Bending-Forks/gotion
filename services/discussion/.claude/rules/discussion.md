# Discussion

- The tests of `internal/adapters/postgres` and of `main_test.go` need a PostgreSQL in `TEST_DATABASE_URL` (`CONTRIBUTING.md`, *Development environment*) and are skipped without it; `postgrestest` of the chassis gives each one its own database.
- Comment threads on pages and blocks (US-09); how each part works is in the Discussion paragraph of *Go services and API gateway* in `docs/_includes/go-services.md`.
- Comment Posted goes through the transactional outbox of the chassis, never straight to Kafka (ADR-05).
- Membership is asked with one query per command whether the users involved are members; Discussion consumes no event of Membership (ADR-03), and `fitness_test.go` fails if a Go file of Discussion names one, by the file of its schema or by its type.
- Editing is asked for the workspace of a page once, when a thread opens on it; the thread keeps it.
- Page Deleted and Block Deleted from Editing are consumed as a conformist, to delete the threads anchored to them: a page takes the threads on its blocks with it, and the sub-pages have a Page Deleted of their own. The deletion takes the lock of each thread first, as a command does, and deletes only the threads it has locked, so a comment posted at the same moment cannot save the thread again. Delete thread returns a Thread Deleted for each deleted thread, which nothing reacts to and Discussion does not publish. A thread opened at the moment its page is deleted, or on a block already deleted, can stay: the client shows only the threads of the blocks in the page.
- Code generated with `go generate ./services/discussion/...`: the strict server from `api/openapi.yaml` (`internal/adapters/rest`), the clients of Membership and Editing from their `api/openapi.yaml` (`internal/adapters/membership`, `internal/adapters/editing`), the access to the data with sqlc and the types of the events from `api/events` (`internal/adapters/postgres`), the types of Page Deleted and Block Deleted from the `api/events` of Editing (`internal/adapters/kafka`).

## State

- `api/` has the OpenAPI specification of the client API and the AsyncAPI specification of Comment Posted.

- The Comment Thread aggregate and its application services, Post comment, which opens a thread or adds to one, Resolve thread and the threads of a page, are in `domain/` and `app/`.

- The adapters keep the threads in PostgreSQL with Comment Posted in the outbox, ask Membership and Editing through the query client of the chassis, and answer the client API.

- The consumers of Page Deleted and Block Deleted delete the threads, in the consumer group `discussion`.

- `main.go` wires them with the Forwarder of the outbox and the consumers, at `MEMBERSHIP_URL` and `EDITING_URL`.

- The contract tests check Comment Posted against the examples of `api/contracts/` and hand the events Discussion expects of Editing to its handlers (`contract_test.go`); the tests of the two lookups serve the query examples of Membership and Editing as their stub.

- The image builds from `services/go.Dockerfile`.
