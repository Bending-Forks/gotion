# Membership

- Check and test from the root of the repository: `go vet ./services/membership/... && go test ./services/membership/...`.
- Members, roles and invitations (US-03), one `Workspace Membership` per workspace.
- Events go through the transactional outbox of the chassis, in the transaction of the command, never straight to Kafka (ADR-05).
- A workspace that does not exist is answered as one the user is not a member of (QA-06).
- Invite member first asks Account for the `UserId` of the email address; a query that fails refuses the command.

## State

`api/` has the OpenAPI and AsyncAPI specifications. The domain has the `WorkspaceMembership` aggregate with its roles and members: `CreateWorkspaceMembership`, the factory, makes the creator the only member, an Admin (Member Joined), `RestoreWorkspaceMembership` rebuilds a stored one, and `Delete` raises Workspace Membership Deleted; invitations, role changes, removal and leaving are not there yet. `internal/app` has the two policies, `CreateWorkspaceMembership` on Workspace Created and `DeleteWorkspaceMembership` on Workspace Deleted, which leaves alone a workspace with no membership; both run in the transaction of their caller. `internal/adapters/postgres` keeps the members in the table `members` (sqlc) and writes the events into the outbox; `WithTransaction` takes the lock of the workspace in a transaction, and every write needs it. `internal/adapters/kafka` reads Workspace Created and Workspace Deleted of Account with the router of the chassis, in the consumer group `membership`, and skips an event outside their schema. `main.go` runs the consumers, the Forwarder of the outbox, the health checks and `/metrics`; there is no REST API yet. `main_test.go` sends the events of Account twice through a real Kafka, and `internal/testdb` gives each integration test its own database.
