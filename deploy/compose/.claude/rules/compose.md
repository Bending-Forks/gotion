# Compose of the whole system

- `compose.yaml` runs every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of the root `compose.yaml`, which it extends without their ports on the host. The commands are in `deploy/README.md`, the conventions in the `deployment` skill, the reasons in *Deployment* of `docs/devops.md`.
- No credential is in the repository: `secrets.sh` writes `.env`, which git ignores and Compose reads, and keeps one that exists. Every worktree shares the instance `gotion-system` and its volumes, so the file lives in the main checkout and a worktree links to it.
- Each service gets its configuration as the environment variables the chassis reads, the same the Kubernetes manifests set: a variable added to a service goes into both.
- `tests/authorization.test.mjs` runs on the system once it is up, with no dependency: `GOTION_URL=http://localhost:<port> node --test "tests/*.test.mjs"` from this folder, with the `COMPOSE_PROJECT_NAME` of the instance, since it reads the copy of the roles of Editing from `editing-db` (`deploy/README.md`). It creates its own users each run.
- `nginx.conf` replaces the one of the client image: the same static files, plus `/v1` forwarded to the gateway, as the Ingress does on Kubernetes.

## State

- Every service, the gateway and the client are in it, and the `system` job of the CI starts them, checks the client, the gateway and the probes of every service, and runs the authorization matrix of `tests/`, which finds the root page in the page tree of the workspace.
