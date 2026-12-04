# Compose of the whole system

- `compose.yaml` runs every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of the root `compose.yaml`, which it extends without their ports on the host. The commands are in the README, the conventions in the `deployment` skill.
- No credential is in the repository: `secrets.sh` writes `.env`, which git ignores and Compose reads, and keeps one that exists. Every worktree shares the instance `gotion-system` and its volumes, so the file lives in the main checkout and a worktree links to it.
- Each service gets its configuration as the environment variables the chassis reads, the same the Kubernetes manifests set: a variable added to a service goes into both.
- `nginx.conf` replaces the one of the client image: the same static files, plus `/v1` forwarded to the gateway, as the Ingress does on Kubernetes.

## State

Every service, the gateway and the client are in it, and the `system` job of the CI starts them and checks the client, the gateway and the probes of Editing, Membership, Discussion and Notification. Account exits at once until its `main` is written, so registering, creating a workspace and opening a page do not work yet; the variables of Account, and the `ACCOUNT_URL` of Membership, follow the connectors of the report, not code that reads them yet.
