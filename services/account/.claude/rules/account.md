# Account

- Check and test from the root of the repository: `go vet ./services/account/... && go test ./services/account/...`; the integration tests need `TEST_DATABASE_URL` (README) and are skipped without it.
- Users and workspaces (US-01, US-02). Sign in signs the JWT with Ed25519 through the `token/` package of the chassis and sets it in the `HttpOnly` cookie; the token carries only the identity of the user (ADR-09). Only Account and the gateway import `token/`.
- Events go through the transactional outbox of the chassis, in the transaction of the command, never straight to Kafka (ADR-05).
- `Email` lowercases the whole address: Gotion sends no email, so the address is only the name a user signs in with, and `Alice@Example.com` and `alice@example.com` are one account.
- Passwords are hashed with Argon2id (`adapters/password`), with the minimum parameters of the OWASP Password Storage Cheat Sheet, and kept as a PHC string, so Sign in can verify against the parameters stored in each hash and changing them needs no migration.
- User Registered is a local event: `main.go` hands it to the first-workspace policy once the user is committed, in a transaction of its own that records the event in `user_registered_applied`, so a repeated one is skipped. A failure there is logged and leaves the user with no workspace, the empty directory that US-02 allows, from which they create one by hand.
- `rest/oapi-codegen.yaml` generates only the operations listed in `include-operation-ids`, so a new handler adds its operation there, and maps `format: email` to a plain string, so the domain checks the address as the client wrote it. The client API reads at most 4 KiB of a body.
- Rename, Delete and Open workspace first ask Membership for the role of the user; a query that fails refuses the command.

## State

Register works end to end (US-01): `domain/` and `app/`, the PostgreSQL adapter with its migration and the outbox, the Argon2id hasher, the client API of Register on the strict server, and `main.go`, which serves it with the health checks and `/metrics` and runs the Forwarder of the outbox. `main.go` also serves on `/internal/v1/` the three queries of the other services: the user of an email address, the names of a batch of workspaces and the main workspace of a user, which stays unset until Open workspace saves it. Migration 00002 adds `deleted` to `workspaces` and `main_workspace_id` to `users`. Sign in and the workspace commands are still missing. `api/` has the OpenAPI and AsyncAPI specifications. The image builds from `services/go.Dockerfile`.
