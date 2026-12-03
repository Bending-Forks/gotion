# Notification

- Check and test from the root of the repository: `go vet ./services/notification/... && go test ./services/notification/...`. The test of `main_test.go` needs a PostgreSQL in `TEST_DATABASE_URL` and a Kafka in `TEST_KAFKA_BROKERS` (README), and is skipped without them; it creates its own database and topics.
- In-app notifications of invitations and mentions (US-10).
- It publishes nothing, so it has no outbox (ADR-05), and it asks no other service.
- Member Invited and Comment Posted are consumed through an anticorruption layer that turns them into its own `Subject`, an invitation or a mention (`internal/adapters/kafka`). An event outside the schema of its producer is logged and skipped.
- Code generated with `go generate ./services/notification/...`: the access to the data with sqlc (`internal/adapters/postgres`) and the types of the events from the `api/events` of Membership and Discussion (`internal/adapters/kafka`).

## State

The Notification aggregate is in `domain/`, with its status that only moves forward and Mark as read by the recipient alone; `app/` has Raise notification, which tells the invitee of an invitation and every user a comment mentions but its author. The adapters keep the notifications in PostgreSQL and raise them from Member Invited and Comment Posted, each event applied once by the router of the chassis; `main.go` runs the consumers beside the health checks and the metrics. The image builds from `services/go.Dockerfile`. Missing: the client API, with the notifications of the user and Mark as read, and the contract examples Notification reads from Membership and Discussion.
