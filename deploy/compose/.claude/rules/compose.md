# Compose of the whole system

- `compose.yaml` runs every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of the root `compose.yaml`, which it extends without their ports on the host. The commands are in `deploy/README.md`, the conventions in the `deployment` skill, the reasons in *Deployment* of `docs/devops.md`.
- No credential is in the repository: `secrets.sh` writes `.env`, which git ignores and Compose reads, and keeps one that exists. Every worktree shares the instance `gotion-system` and its volumes, so the file lives in the main checkout and a worktree links to it.
- Each service gets its configuration as the environment variables the chassis reads, the same the Kubernetes manifests set: a variable added to a service goes into both.
- `tests/authorization.test.mjs` and `tests/cascades.test.mjs` share `tests/system.mjs` and run on the system once it is up, with no dependency: `GOTION_URL=http://localhost:<port> node --test --test-concurrency=1 "tests/*.test.mjs"` from this folder, with the `COMPOSE_PROJECT_NAME` of the instance, since they query the service databases and `cascades.test.mjs` stops and restarts consumer containers mid-cascade (`deploy/README.md`). `--test-concurrency=1` keeps the files from running at once while a container is stopped; run the cascade tests against an isolated `COMPOSE_PROJECT_NAME` and `GOTION_PORT_PREFIX` (with matching `GOTION_URL`) whenever another session or worktree may be using `gotion-system`. They create their own users each run.
- `tests/gherkin` is a standalone Go test module. Run `GOWORK=off go test -count=1 -v ./...` from that folder after readiness. Set `COMPOSE_PROJECT_NAME` and `GOTION_URL` for a named instance. Register features and step initializers as described in *Testing* of `docs/implementation.md`.
- `nginx.conf` replaces the one of the client image: the same static files, plus `/v1` forwarded to the gateway, as the Ingress does on Kubernetes.

## State

- Every service, the gateway and the client are in it, and the `system` job of the CI starts them, checks the client, the gateway and the probes of every service, and runs `tests/` one file at a time: the authorization matrix (`authorization.test.mjs`) and the cross-service event cascades (`cascades.test.mjs`), including stopping and restarting each consumer service mid-cascade.

- `tests/gherkin` executes the membership acceptance scenarios from the report in the `system` job after readiness.
