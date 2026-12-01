# API gateway

- Check and test from the root of the repository: `go vet ./services/gateway/... && go test ./services/gateway/...`.
- No domain and no database: no `domain/`, `app/` or `migrations/`, and it imports neither `postgres/` nor `outbox/` of the chassis.
- `internal/proxy/` forwards the requests of the client to the services, and the WebSocket of page `P` to the Editing instance `hash(P) mod N`, with `net/http/httputil.ReverseProxy`. A REST request is routed by the resource at the start of its path, with the patterns of `http.ServeMux` (the most specific wins): `/v1/users`, `/v1/sessions` and `/v1/workspaces` to Account; the `members`, `invitations` and `leave` of a workspace to Membership; `/v1/pages/{pageId}/threads` and `/v1/threads/` to Discussion; the rest of `/v1/pages/` to Editing. A new endpoint under one of these resources needs no change here; a new resource does. Any other path gets a 404, and a service that does not answer a 502.
- `internal/directory/` composes the Workspace directory from the queries to Membership and Account (API Composition).
- `internal/auth/` checks every request under `/v1/` and every WebSocket upgrade before it goes on: the sign-in token in the cookie `__Host-gotion-token`, accepting only EdDSA, except on Register and Sign in (`POST /v1/users`, `POST /v1/sessions`); any `X-User-Id` sent by the client is removed and set to the `sub` of the token, and an upgrade whose `Origin` is not `PUBLIC_ORIGIN` is refused (ADR-09). A refused request gets a 401 or a 403 with a problem body, as the services answer.

## State

`main.go` serves `/health/live`, `/health/ready` and `/metrics`, and puts `internal/auth/` in front of `/v1/`; it reads `PORT`, `TOKEN_PUBLIC_KEY`, `PUBLIC_ORIGIN` and `ACCOUNT_URL`, `MEMBERSHIP_URL`, `EDITING_URL`, `DISCUSSION_URL`. `internal/proxy/` forwards the REST requests; the WebSocket is not forwarded yet. `internal/directory/` holds just its `doc.go`. The image builds from `services/go.Dockerfile`.
