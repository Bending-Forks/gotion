# Notification

- The tests of `main_test.go` need a PostgreSQL in `TEST_DATABASE_URL`, that of the consumers also a Kafka in `TEST_KAFKA_BROKERS` (`CONTRIBUTING.md`, *Development environment*), and are skipped without them; they create their own database and topics.
- In-app notifications of invitations and mentions (US-10); how each part works is in the Notification paragraph of *Go services and API gateway* in `docs/_includes/go-services.md`.
- It publishes nothing, so it has no outbox (ADR-05), and it asks no other service. Only the gateway calls it, at `/v1/notifications`.
- The client API (`internal/adapters/rest`) lists the notifications of the user, delivering those still raised, and marks one as read; a notification of someone else is answered with the 404 of one that does not exist. The status only moves forward, also in the `UPDATE` of the store, so two requests at once never take it back.
- Member Invited and Comment Posted are consumed through an anticorruption layer that turns them into its own `Subject`, an invitation or a mention (`internal/adapters/kafka`). An event outside the schema of its producer is logged and skipped.
- Code generated with `go generate ./services/notification/...`: the strict server of `api/openapi.yaml` with oapi-codegen (`internal/adapters/rest`), the access to the data with sqlc (`internal/adapters/postgres`) and the types of the events from the `api/events` of Membership and Discussion (`internal/adapters/kafka`).

## State

- The Notification aggregate is in `domain/`, with its status; `app/` has Raise notification, which tells the invitee of an invitation and every user a comment mentions but its author, Deliver notification and Mark as read.

- The adapters keep the notifications in PostgreSQL, raise them from Member Invited and Comment Posted, each event applied once by the router of the chassis, and serve the client API of `api/openapi.yaml`.

- `main.go` serves the client API beside the consumers, the health checks and the metrics.

- `main_test.go` hands the examples Notification keeps in the `api/contracts/notification/` of Membership and Discussion to its handlers, and checks the invitation and the mention they raise.

- The image builds from `services/go.Dockerfile`.
