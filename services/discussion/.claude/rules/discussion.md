# Discussion

- Check and test from the root of the repository: `go vet ./services/discussion/... && go test ./services/discussion/...`. The tests of `internal/adapters/postgres` and of `main_test.go` need a PostgreSQL in `TEST_DATABASE_URL` (README) and are skipped without it; `internal/testdb` gives each one its own database.
- Comment threads on pages and blocks (US-09).
- Comment Posted goes through the transactional outbox of the chassis, never straight to Kafka (ADR-05).
- Membership is asked with one query per command whether the users involved are members; Discussion consumes no event of Membership (ADR-03), and `fitness_test.go` fails if a Go file of Discussion names one, by the file of its schema or by its type.
- Editing is asked for the workspace of a page once, when a thread opens on it; the thread keeps it.
- Page Deleted and Block Deleted from Editing are consumed as a conformist, to delete the threads anchored to them.
- Code generated with `go generate ./services/discussion/...`: the strict server from `api/openapi.yaml` (`internal/adapters/rest`), the clients of Membership and Editing from their `api/openapi.yaml` (`internal/adapters/membership`, `internal/adapters/editing`), the access to the data with sqlc and the types of the events from `api/events` (`internal/adapters/postgres`).

## State

`api/` has the OpenAPI specification of the client API and the AsyncAPI specification of Comment Posted. The Comment Thread aggregate and its application services (Post comment, which opens a thread or adds to one, Resolve thread, the threads of a page) are in `domain/` and `app/`. The adapters keep the threads in PostgreSQL with Comment Posted in the outbox, ask Membership and Editing through the query client of the chassis, taking an answer outside their specification (a list or an identity missing, a 404 that is not the problem of a missing page) as no answer, so the command is refused with 503, and answer the client API; `main.go` wires them with the Forwarder of the outbox, at `MEMBERSHIP_URL` and `EDITING_URL`. The image builds from `services/go.Dockerfile`. Missing: the consumers of Page Deleted and Block Deleted, and the contract examples Discussion reads from Membership and Editing.
