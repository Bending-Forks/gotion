# Notification

- Check and test from the root of the repository: `go vet ./services/notification/... && go test ./services/notification/...`. The tests of `main_test.go` need a PostgreSQL in `TEST_DATABASE_URL`, that of the consumers also a Kafka in `TEST_KAFKA_BROKERS` (README), and are skipped without them; they create their own database and topics.
- In-app notifications of invitations and mentions (US-10).
- It publishes nothing, so it has no outbox (ADR-05), and it asks no other service. Only the gateway calls it, at `/v1/notifications`.
- The client API (`internal/adapters/rest`) lists the notifications of the user, delivering those still raised, and marks one as read; a notification of someone else is answered with the 404 of one that does not exist. The status only moves forward, also in the `UPDATE` of the store, so two requests at once never take it back.
- Member Invited and Comment Posted are consumed through an anticorruption layer that turns them into its own `Subject`, an invitation or a mention (`internal/adapters/kafka`). An event outside the schema of its producer is logged and skipped.
- Code generated with `go generate ./services/notification/...`: the strict server of `api/openapi.yaml` with oapi-codegen (`internal/adapters/rest`), the access to the data with sqlc (`internal/adapters/postgres`) and the types of the events from the `api/events` of Membership and Discussion (`internal/adapters/kafka`).

## State

The Notification aggregate is in `domain/`, raised with its status; `app/` has Raise notification, which tells the invitee of an invitation and every user a comment mentions but its author. Deliver notification and Mark as read are in `app/` too. The adapters keep the notifications in PostgreSQL and raise them from Member Invited and Comment Posted, each event applied once by the router of the chassis, and the client API of `api/openapi.yaml` lists and reads them; `main.go` serves it beside the consumers, the health checks and the metrics. The image builds from `services/go.Dockerfile`. `main_test.go` hands the examples Notification keeps in the `api/contracts/notification/` of Membership and Discussion to the router of the chassis with the handlers of `kafka.Register`, through `Deliver`, and checks the invitation and the mention they raise. Missing: the inbox of the client still shows no notification.
