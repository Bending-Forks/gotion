### Go services and API gateway

On Go 1.26+, `go.work` joins six modules. Account, Membership, Discussion, Notification and the gateway share [`packages/chassis`](design.html#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries). Only the chassis, [adapters](design.html#hexagonal-architecture) and `main` use third-party libraries.

| Concern | Library | Purpose |
|---|---|---|
| REST and Query APIs | `net/http`, `oapi-codegen` | Generate strict OpenAPI servers with typed requests and responses for the four domain services |
| Kafka consumers | `watermill`, `watermill-kafka`, `IBM/sarama` | Subscribe by topic in one group per service and dispatch by event type and version |
| [Outbox](design.html#adr-05-go-publishers-use-a-transactional-outbox-with-polling) | `watermill-sql`, Watermill Forwarder, `watermill-kafka` | Commit events with the command and publish to Kafka by aggregate ID |
| HTTP clients | `net/http`, `oapi-codegen`, `sony/gobreaker/v2` | Protect generated query clients with deadlines, retries and circuit breakers |
| [Sign-in token](design.html#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie) | `golang-jwt/jwt/v5`, `crypto/ed25519` | Account signs the token and the gateway verifies it |
| Passwords | `golang.org/x/crypto/argon2` | Store the Argon2id hash, random salt and parameters (19 MiB, two passes, one lane) in a PHC string |
| Database | `jackc/pgx/v5`, `sqlc` | Pool connections and generate typed queries from SQL |
| [Migrations](design.html#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own) | `pressly/goose` | Apply embedded SQL migrations at startup |
| Metrics | `prometheus/client_golang` | Serve `/metrics` with `promhttp` |
| [Event types](design.html#adr-08-contracts-are-json-schema-with-no-schema-registry) | `go-jsonschema` | Generate types from the JSON schemas in AsyncAPI |
| [Logs](design.html#observability) | `log/slog`, `getsentry/sentry-go` | Write JSON to stdout and, if `SENTRY_DSN` is set, send errors to Sentry |
| Health and configuration | Standard library | Serve probes and read settings with `os.Getenv` |

**The chassis module** provides one [`queryclient.Client` per callee](design.html#dependencies-at-run-time). Within a single 500 ms deadline, the client can retry a replayable request once after a connection error, read error or 5xx response. It returns 4xx responses directly. The breaker ignores caller cancellations and expired caller deadlines. After six consecutive failed calls, it opens for 5 s, then allows one trial call.

Only Account and the gateway import `token/`. They read PEM keys from `TOKEN_PRIVATE_KEY` and `TOKEN_PUBLIC_KEY` respectively. [ADR-09](design.html#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie) defines the cookie and verification rules.

**Events.** The Go chassis generates one [envelope](design.html#contracts) type from `api/envelope.schema.json`. Inside the command transaction, `outbox.Publish` checks the topic name and rejects malformed envelopes, invalid UUIDs, missing bodies or timestamps and messages over 512 KiB. Concurrent writers take `pg_advisory_xact_lock` on the aggregate before writing. A row lock could assign transaction IDs before the writers finish waiting, reversing the [publication order](design.html#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries).

Each replica of a Go publisher runs a Forwarder. It retries the initial connection to `KAFKA_BROKERS` every 5 s and polls every 500 ms. The active publisher holds the offset lock until all in-sync replicas acknowledge the send. During an outage its transaction can remain open while commands continue to commit. Every 5 s the Forwarder updates `outbox_pending_events` and `outbox_oldest_pending_event_age_seconds`. Hourly cleanup removes acknowledged rows written more than 24 hours ago.

The router waits for Kafka at startup. New groups start at the oldest retained record. The router logs and skips malformed envelopes and ignores unhandled types or versions. It checks `applied_events` before invoking the handler and inserts the ID afterwards in the same transaction. This lets the handler lock its aggregate before any write. If concurrent deliveries race, the losing insert rolls back that handler's changes. All four Go consumers migrate `consumer.Schema`. The three publishers also migrate `outbox.Schema`, which a test compares with Watermill's schema.

Every Go service reads `PORT` (default `8080`) and serves [probes](design.html#observability) at `/health/live` and `/health/ready`. `http_requests_total` counts requests by adapter and status code. `http_request_duration_seconds` groups durations by adapter. A server, consumer or Forwarder failure stops the service. On `SIGTERM` the server allows 10 s for outstanding requests.

**Code generation.** Callers, including the gateway, generate clients from each callee's OpenAPI specification. CI regenerates code from [API specifications](design.html#adr-08-contracts-are-json-schema-with-no-schema-registry) and SQL and rejects differences from the committed files.

**Data access.** At startup the chassis opens the pool and applies pending migrations from `migrations/`. Replicas try to acquire the PostgreSQL advisory lock once a second for up to five minutes. Readiness checks call `Ping`. In `internal/adapters/postgres/`, sqlc reads the migrations as the schema. Generated queries run on the pool or in a transaction shared with the [outbox](design.html#adr-05-go-publishers-use-a-transactional-outbox-with-polling).

**The API gateway** checks authentication before routing protected requests. Its `httputil.ReverseProxy` restores the verified `X-User-Id` after stripping hop-by-hop headers, even if the client's `Connection` header named it. The proxy never exposes `/internal/`.

The most specific path wins. For example, Account handles workspaces, Membership handles their members and invitations, and Editing serves the page tree and export. Discussion handles threads even under a page path. Each service has a `<SERVICE>_URL`. Any Editing replica can answer REST requests, but [page sessions](design.html#state-and-scaling) use the ordered `EDITING_INSTANCES` list, falling back to `EDITING_URL` for one instance. On Kubernetes these are [absolute DNS names](#chaos-test-of-editing).

REST forwarding has a 10 s deadline. A workspace export can stream for 2 minutes. Connection and response header timeouts remain 10 s each, including for WebSocket upgrades. An established session has no such deadline. A failed connection or header timeout returns 502.

The gateway answers `GET /v1/directory` itself. A plain handler uses generated response types and query clients with a 500 ms budget per call to [compose the directory](design.html#api-composition). The client offers Accept and Decline only for pending invitations, even if an older notification remains visible.

**Account** stores email addresses in lower case because they serve as sign-in names. The unique index on `users.email` turns a concurrent duplicate registration into a 409. After the user commits, a separate transaction creates the first workspace, enqueues Workspace Created and records the user ID in `user_registered_applied`. Failure leaves the user registered. Each successful sign-in retries the policy. The record prevents both a second first workspace and the recreation of one the user deleted.

Sign-in verifies the password using the salt and parameters in the stored Argon2id hash. At most two derivations run per instance to bound memory use. The API requires JSON bodies, excluding cross-site form submissions. An unknown address and a wrong password both return 401 for well-formed credentials.

To enforce [QA-07](analysis.html#security) across replicas, Account locks the user's sign-in attempts, discards expired failures and records the new attempt in `failed_sign_ins` before checking the password. It removes that row on success or if verification could not run. Concurrent attempts therefore count towards the limit. After five failures in 15 minutes, even a correct password gets 429 until the oldest failure expires. `Retry-After` gives the wait in seconds. Separate counters track failed and throttled attempts.

Users read and update their profile at `/v1/users/me`. A name change requires both parts. An empty string clears a part, while a missing or null part returns 400. `GET /v1/users` accepts up to 100 IDs and applies the [profile visibility rule](design.html#user), omitting unknown and inaccessible users alike.

Before renaming, deleting or opening a workspace, Account checks the role through `MEMBERSHIP_URL` outside the transaction. No lock waits for a network reply. A failed lookup returns 503. Non-members get the same 404 as for an unknown workspace. Only Admins can rename or delete. Any member can open.

Client commands that create, rename or delete a workspace lock that workspace. Deletion keeps the row marked `deleted`. Creation and deletion publish through the outbox. Workspace Renamed and Main Workspace Changed stay local. Opening a workspace locks the user, as does the policy that clears a lost [main workspace](design.html#user). For Workspace Membership Deleted, the `account` consumer checks affected users in ID order. Component tests use PostgreSQL, a Membership HTTP stub and Kafka.

**Membership** stores members and roles in `members` and pending invitations in `invitations`, with the invitee, role and inviting Admin. At least one Admin must remain, so the member rows establish that the aggregate exists. Under a workspace lock, each command reloads the aggregate, replaces both sets of rows and writes any outgoing event to the outbox in one transaction.

The `membership` consumer group follows Account as a conformist. Workspace Created makes the creator Admin and emits Member Joined. Workspace Deleted removes the membership if present and emits Workspace Membership Deleted. Both handlers lock the workspace before writing. The router records each event in the same transaction to handle redelivery. Invalid event data or malformed UUIDs are logged and skipped.

The four [internal queries](design.html#membership-1) use `/internal/v1/`. The members and fellows queries accept up to 100 users. For a missing workspace, the role query returns 404 and the members query returns an empty list. A non-member and a set containing only non-members get the same respective answers.

Under `/v1/`, the gateway supplies `X-User-Id`. Any member can list members and invitations. Membership returns 404 to outsiders, 403 for administration by other roles and 409 for losing the last Admin. Request bodies are limited to 4 KiB.

Invite member checks the Admin role before looking up an email at `ACCOUNT_URL` to protect registered addresses. The lookup runs outside the transaction to avoid holding a lock across the network. The aggregate checks the role again under lock. An unknown address returns 422, an existing member or pending invitation 409 and an unavailable Account 503. Only the invitee can answer. Others get the same 404 as for a missing invitation. Acceptance publishes Member Joined with the invited role. Invitation Declined stays local because no other context uses it.

Component tests exercise redelivery through Kafka and run the APIs against PostgreSQL with an HTTP stub for Account.

**Discussion** stores the workspace, page and optional block ID (replica and counter) in `comment_threads`. Each row in `comments` records its position and mentions. Every post, including the first, writes Comment Posted to the outbox in the same transaction. [Queries to Editing and Membership](design.html#dependencies-at-run-time) run before the transaction. A non-member sees an empty thread list.

The `discussion` consumer group handles Page Deleted and Block Deleted. Page deletion includes threads on its blocks. A block deletion affects only that block's threads. Discussion locks matching threads in ID order and deletes only those threads and their comments. Thread Deleted stays local.

A reply reads the thread for the membership check and again under the same lock. If deletion wins, the second read fails. Otherwise the reply can commit first. Neither order recreates a deleted thread. A new thread opened during page deletion or on an already deleted block can survive. The client hides threads on absent blocks.

Discussion logs and skips malformed envelopes and invalid deletion events. Component tests use PostgreSQL and HTTP stubs for Editing and Membership.

**Notification** consumes invitations and mentions in the `notification` group. Each row in `notifications` holds the recipient, status, workspace and sender. Mentions also identify the page, thread and comment.

The gateway forwards `/v1/notifications` to `NOTIFICATION_URL`. The service lists the recipient's notifications newest first. A conditional `UPDATE` prevents concurrent delivery from changing Read back to Delivered. Mark as read returns the same 404 for another user's notification as for a missing one. Component tests exercise the API against PostgreSQL and send duplicate events through Kafka.
