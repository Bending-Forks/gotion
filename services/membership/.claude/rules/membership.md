# Membership

- Check and test from the root of the repository: `go vet ./services/membership/... && go test ./services/membership/...`.
- Members, roles and invitations (US-03), one `Workspace Membership` per workspace.
- Events go through the transactional outbox of the chassis, in the transaction of the command, never straight to Kafka (ADR-05).
- A workspace that does not exist is answered as one the user is not a member of (QA-06).
- Invite member first asks Account for the `UserId` of the email address; a query that fails refuses the command.

## State

`api/` has the OpenAPI and AsyncAPI specifications. The domain has the `WorkspaceMembership` aggregate with its roles and members: `CreateWorkspaceMembership`, the factory, makes the creator the only member, an Admin (Member Joined), and `Delete` raises Workspace Membership Deleted; invitations, role changes, removal and leaving are not there yet. `internal/app` has the two policies, `CreateWorkspaceMembership` on Workspace Created and `DeleteWorkspaceMembership` on Workspace Deleted, which leaves alone a workspace with no membership; both run in the transaction of their caller, which deduplicates a redelivered event. Their repository and event publisher are ports, with in-memory fakes in the sociable tests of `internal/app`; no adapter implements them yet, so there is no consumer, database or outbox. `main.go` is empty. The image builds from `services/go.Dockerfile`; while `main.go` is empty, the container exits as soon as it starts.
