# Go chassis

- The integration tests need a PostgreSQL in `TEST_DATABASE_URL` and a Kafka in `TEST_KAFKA_BROKERS` (`CONTRIBUTING.md`, *Development environment*), and each is skipped without the one it needs; `internal/chassistest` gives each test its own database and topic. `postgres/postgrestest` gives the integration test of a service its own database, with the migrations of the service applied, and `contracttest` runs its contract tests.
- One package per concern (`server`, `health`, `metrics`, `config`, `logging`, `postgres`, `event`, `consumer`, `outbox`, `queryclient`, `token`, `contracttest`); a service imports only the ones it needs, and each package has its own tests. `scripts/coverage.sh` leaves out of the coverage the packages whose name ends in `test` (`contracttest`, `internal/chassistest`, `postgres/postgrestest`), so a new package that only tests use takes such a name.
- It never imports a service and holds no rule of any bounded context.
- It is a thin chassis assembled from the libraries ADR-07 chose, one per concern, not a framework and not written from scratch: the table of *Go services and API gateway* in `docs/_includes/go-services.md` lists them, and each `doc.go` names its library.
- Only the glue is ours: the wiring of each library, the task that deletes the old rows of the outbox and the metrics of the pending ones, the deduplication on the identifier of the envelope. Don't hand-write what a chosen library covers, and don't replace one, without a new decision.
- Watermill's `Message` type stays inside the chassis and the adapters, never in a domain or an application service. No OpenTelemetry.
- A query to another service goes through a `queryclient.Client`, one per callee, passed to the client `oapi-codegen` generates with `WithHTTPClient`. The adapter turns any error of the call into a refused command (503), and maps each 4xx to its meaning in Contracts.

## State

- `server`: `Run` serves the handler of a service with its background tasks beside it, and the failure of any of them stops all; `BadRequest` and `Failed` answer as a Problem a request outside the specification and an unexpected failure of the strict server.

- `health` and `logging` are implemented. Given a `SENTRY_DSN`, which only a developer sets, `logging.New` also reports each Error record to Sentry, its error wrapped in its message, and `logging.Flush`, which every `main.go` calls before `os.Exit`, sends what is left.

- `config` reads `PORT`, `DATABASE_URL`, `KAFKA_BROKERS`, `<SERVICE>_URL` for the base URL of a service it queries, `<SERVICE>_INSTANCES` for the instances of a StatefulSet, the keys of the sign-in token from `TOKEN_PRIVATE_KEY` and `TOKEN_PUBLIC_KEY`, and `PUBLIC_ORIGIN`.

- `metrics` has the Prometheus HTTP metrics, and `Registerer` for the metrics of the other packages.

- `postgres`: `Open` opens the pgx pool and applies the goose migrations under an advisory lock, and the `Ping` of the pool is the readiness check; `postgrestest` gives the integration test of a service its own database, with the migrations of the service applied.

- `event` has the envelope generated from `api/envelope.schema.json`, `NewEnvelope` and `Read`, which put the body of an event into an envelope and check it against its generated type, `ParseUUID` and the synchronous Kafka publisher keyed by the aggregate.

- `consumer` applies each event once, in the transaction of its change; `Deliver` applies one record with the handlers of the router, as `Run` does, for the tests of a consumer without Kafka.

- `outbox` writes the events in the transaction of the command, sends them with the Forwarder of Watermill, deletes the sent rows written more than a day ago and measures the pending ones.

- `queryclient` is implemented.

- `token` signs and checks the sign-in token and names the cookie that carries it.

- `contracttest`, only for tests, reads the examples of `api/contracts/<consumer>/` (`Examples`), checks against them the events a provider publishes in its scenario (`Published`, `Outbox`) and the answers of its handlers (`Answered`), reads an event example as the router does (`Envelope`) and serves query examples to the HTTP client of a consumer (`Stub`).
