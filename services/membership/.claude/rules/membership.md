# Membership

- The integration tests need a PostgreSQL in `TEST_DATABASE_URL`, and `main_test.go`, which sends the events of Account through Kafka, also a Kafka in `TEST_KAFKA_BROKERS` (`CONTRIBUTING.md`, *Development environment*); each is skipped without what it needs, and `postgrestest` of the chassis gives each one its own database.
- Members, roles and invitations (US-03), one `Workspace Membership` per workspace; how each part works is in the Membership paragraph of *Go services and API gateway* in `docs/_includes/go-services.md`.
- Events go through the transactional outbox of the chassis, in the transaction of the command, never straight to Kafka (ADR-05).
- A workspace that does not exist is answered as one the user is not a member of (QA-06).
- Only an Admin invites, changes roles and removes members, and Change member role, Remove member and Leave workspace are refused when they would leave the workspace with no Admin; any member may leave, even their only workspace.
- A command of the client API runs through `Transactor.InTransaction`, which takes the lock of the workspace before any write; the policies run in the transaction of the router instead. The client API reads at most 4 KiB of a body.
- Invite member checks that the user is an Admin, then asks Account for the `UserId` of the email address, outside the transaction; a query that fails refuses the command. Only the invitee accepts or declines, and Invitation Declined is not published.

## State

- `api/` has the OpenAPI and AsyncAPI specifications.

- The domain has the `WorkspaceMembership` aggregate with its members, roles and pending invitations, which raises Member Joined, Member Role Changed, Member Removed, Member Left, Workspace Membership Deleted, Member Invited and Invitation Declined.

- `internal/app` has the policies on Workspace Created and Workspace Deleted; the commands Change member role, Remove member, Leave workspace, Invite member, Accept invitation and Decline invitation; the queries of the members and of the invitations for the client, and `RoleOf`, `MembersAmong`, `WorkspacesOfUser` and `FellowsOf` for the other services. The last query includes pending invitations separately from memberships.

- `internal/adapters/postgres` keeps the members and the invitations (sqlc), writes the events into the outbox and takes the lock of the workspace for every write.

- `internal/adapters/kafka` reads Workspace Created and Workspace Deleted of Account in the consumer group `membership`.

- `internal/adapters/account` asks Account `findUserByEmail` at `ACCOUNT_URL`.

- `internal/adapters/rest` serves the four queries under `/internal/v1/` and, under `/v1/`, the members, their roles, Leave workspace and the invitations.

- `main.go` runs the client API, the queries, the consumers, the Forwarder of the outbox, the health checks and `/metrics`.

- The contract tests check the events of a scenario and the answers to the queries against the examples of the consumers in `api/contracts/` (`contract_test.go`), and what Membership expects of Account: its events (`main_test.go`) and the answers of `findUserByEmail` (the test of `adapters/account`).

- The image builds from `services/go.Dockerfile`.
