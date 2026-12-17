# Account

- The integration tests need a PostgreSQL in `TEST_DATABASE_URL`, and `consumer_test.go` also a Kafka in `TEST_KAFKA_BROKERS` (`CONTRIBUTING.md`, *Development environment*); each is skipped without what it needs.
- Users and workspaces (US-01, US-02); how each part works is in the Account paragraph of *Go services and API gateway* in `docs/_includes/go-services.md`. Sign in signs the JWT with Ed25519 through the `token/` package of the chassis and sets it in the `HttpOnly` cookie; the token carries only the identity of the user (ADR-09). Only Account and the gateway import `token/`.
- Events go through the transactional outbox of the chassis, in the transaction of the command, never straight to Kafka (ADR-05).
- `Email` lowercases the whole address: Gotion sends no email, so the address is only the name a user signs in with, and `Alice@Example.com` and `alice@example.com` are one account.
- Passwords are hashed with Argon2id (`adapters/password`), with the minimum parameters of the OWASP Password Storage Cheat Sheet, and kept as a PHC string, so Sign in can verify against the parameters stored in each hash and changing them needs no migration. At most two hashes are computed at a time in an instance (`derivations`), which keeps it within its memory limit.
- User Registered is a local event: `main.go` hands it to the first-workspace policy once the user is committed, in a transaction of its own that records the event in `user_registered_applied`, so a repeated one is skipped. A failure there is logged and leaves the user with no workspace, the empty directory that US-02 allows, from which they can create one by hand; Sign in also invokes the same idempotent policy so a failed first-workspace transaction recovers on sign-in without duplicating or recreating a deleted workspace.
- `rest/oapi-codegen.yaml` generates only the operations listed in `include-operation-ids`, so a new handler adds its operation there, and maps `format: email` to a plain string, so the domain checks the address as the client wrote it. The client API reads at most 4 KiB of a body, and only as `application/json`, so a form posted from another site cannot sign a user in.
- Sign in counts an attempt as failed from its start: `SignInAttempts.Start` deletes the failures of the user out of the window, checks the rest with `domain.CheckFailedSignIns` and writes the attempt into `failed_sign_ins`, all under the advisory lock `sign-in <user>`, and `Forget` deletes it once the password matches, or when it could not be checked. So attempts sent at once to any instance get at most five password checks before the throttle. The domain and `app/` don't know the token: the REST adapter signs it and sets the cookie.
- Rename, Delete and Open workspace first ask Membership for the role of the user, before the transaction, through `adapters/membership`; a query that fails refuses the command with 503. A user who is not a member gets the 404 of a workspace that does not exist, with the same body.
- The main workspace is a field of User. Open workspace and the policy that clears a lost main workspace change it under the lock of the user, `Users.WithUser`, so that one does not overwrite the other: the policy runs in the transaction of the router of the chassis, which `postgres.WithTransaction` hands to the repositories. Neither publishes Main Workspace Changed, which no other context follows.
- A deleted workspace keeps its row with `deleted` set, so the domain refuses every further command on it. A command takes the lock of the workspace with `Workspaces.InTransaction` before any write.

## State

- Register and Sign in work end to end: `domain/` and `app/`, the PostgreSQL adapter with its migrations and the outbox, the Argon2id hasher and verifier, and the client API, with the counters of failed and throttled sign-ins. Sign out (`DELETE /v1/sessions`) expires the cookie in the REST adapter.

- Create, Rename, Delete and Open workspace work end to end, with Workspace Created and Workspace Deleted in the outbox.

- The profiles work end to end: the `PersonName` of `domain/user.go`, given on registration and changed with `ChangeName`, the `Profiles` query of `app/profiles.go`, which asks Membership `findFellows` before it gives the profile of another user, and `GET /v1/users`, `GET` and `PUT /v1/users/me`, which refuses with 400 a name without both parts, since the generated type would read a missing one as empty (`profiles_test.go`).

- `/internal/v1/` serves the queries of the other services: the user of an email address, the names of a batch of workspaces and the main workspace of a user.

- `adapters/kafka` consumes Member Removed, Member Left and Workspace Membership Deleted in the group `account`, to clear a main workspace the user has lost.

- `main.go` reads `TOKEN_PRIVATE_KEY` and `MEMBERSHIP_URL`, serves the API with the health checks and `/metrics`, and runs the Forwarder of the outbox and the consumer.

- `api/` has the OpenAPI and AsyncAPI specifications.

- The contract tests check Workspace Created, Workspace Deleted and the answers to the queries against the examples of the consumers in `api/contracts/` (`contract_test.go`), and what Account expects of Membership: its events (`consumer_test.go`) and the answers of the role and fellows queries (the test of `adapters/membership`).

- The image builds from `services/go.Dockerfile`.
