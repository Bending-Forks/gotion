---
name: deployment
description: Package and run the system - the Dockerfile of a service, the gateway or the client, Docker Compose for development and for the whole system, the Kubernetes manifests (Deployment, StatefulSet, Service, ConfigMap, Secret, Ingress, probes, resources) and the one-command installation of QA-08. Use it for any task on images, Compose, Kubernetes or kind, and before starting, stopping or resetting the Compose instance shared by the worktrees.
---

# Deployment

The target is in *Deployment* (`docs/devops.md`, with its picture) and in *State and scaling* (`docs/_includes/microservices.md`): one container per service; the stateless services as Deployments; Editing, Kafka and every database as StatefulSets, each with its own volume; one PostgreSQL server per service (ADR-06); a single node.

## Images

- One image per deployable (each service, the gateway, the client), and one process per container. The Go services share `services/go.Dockerfile`, with the service as the build argument `SERVICE`; Editing and the client have their own `Dockerfile`, in their folder; `CONTRIBUTING.md` has the commands.
- Build from the root of the repository: a Go service needs the chassis module through `go.work`, and Editing needs the CRDT package through the npm workspaces.
- Order the Dockerfile for the cache: first the dependency manifests (`go.work`, `go.mod` and `go.sum`; `package.json` and `package-lock.json`), then the download, then the sources. A `.dockerignore` keeps out `node_modules`, build outputs and anything secret.
- Ship only what runs: the Go binary built in one stage and copied into a minimal runtime image; Editing on the official Node.js image, for the native binding of Kafka (ADR-07); the client as static files.
- Run as a user other than root.
- Nothing that depends on the environment goes inside: configuration and secrets arrive as environment variables at run time.
- Tag with something immutable, the commit or the release version; `latest` alone doesn't say what is running. The manifests take every image of the system with one tag, from `images` in `kustomization.yaml`.

## Docker Compose

- Two files. `compose.yaml` holds the servers of development and of the integration tests, with fixed credentials. `deploy/compose/compose.yaml` is the whole system: it extends those servers without their host ports, takes its credentials from the `.env` that `deploy/compose/secrets.sh` writes in the main checkout and links from every worktree, sets on each service the same variables as the Kubernetes manifests, and publishes only the client, whose nginx forwards `/v1` to the gateway.
- A container reaches another by its service name.
- Every stateful container has a healthcheck that is cheap and changes nothing (`pg_isready`, a metadata request to Kafka), and a service waits for its dependencies with `depends_on` and `condition: service_healthy`. Editing checks its `/health/ready` with the Node.js of its image. The Go images are distroless, with no shell to run a healthcheck in, so the CI checks their `/health/ready` from the container of the client.
- Data lives in named volumes: `docker compose down` keeps them, `down -v` deletes them.
- Each service runs its migrations at start (ADR-06), so no manual database step is ever needed (QA-08).

### Shared instance

The project of `compose.yaml` is named `gotion`, so every checkout and worktree shares one instance, and it may belong to another session. The same holds for `gotion-system`, the project of `deploy/compose/compose.yaml`.

- Before you start, stop or reset it, check whether other agent sessions are open (`ListAgents`, `git worktree list`) and what is running (`docker compose ls`).
- Never stop, recreate or `down` the containers of an instance another session may be using: an `up` from a branch that changes `compose.yaml` recreates them too.
- When you need an instance of your own, for such a branch or for data you will reset, start a second one with its own name and ports, `COMPOSE_PROJECT_NAME=gotion-<task> GOTION_PORT_PREFIX=<1 to 5> docker compose up -d`, after checking that the name is not in `docker compose ls` and the ports are free (`ss -ltn`); then stop only that one, with the same variables.

## Kubernetes

- Declarative manifests, versioned in the repository; no change by hand with `kubectl`.
- Each stateless service is a Deployment behind a ClusterIP Service, and a caller uses the DNS name of the Service.
- Editing is a StatefulSet behind a headless Service, so that the gateway reaches each instance by its stable name; don't change its number of replicas outside the procedure in *State and scaling*. Kafka and each PostgreSQL are StatefulSets with a volume claim.
- Liveness probe on `/health/live`, readiness probe on `/health/ready`, with a startup allowance for the replay of Editing (`observability` skill). The client is nginx with static files and has neither: nginx would answer those paths with `index.html` like any other that is no file, so its probes go to `/`, which checks that nginx serves the client.
- Configuration from a ConfigMap, credentials and keys from a Secret, both as environment variables. The ConfigMaps come from the `configMapGenerator` of `kustomization.yaml`, whose hashed names roll a Deployment out when its configuration changes.
- Every container runs as a user other than root, with `runAsNonRoot`. The distroless image names its user `nonroot`, which the kubelet cannot check, so a Go service also sets `runAsUser` and `runAsGroup` to 65532.
- Requests and limits of CPU and memory on every container, so the scheduler can place each pod and none starves the node.
- The Ingress leads only to the client and the gateway: the services trust `X-User-Id`, which only the gateway sets (ADR-09). It serves HTTPS, since the cookie of ADR-09 is `Secure`.

## Check it

- Every container reaches ready, in Compose and on kind (`kubectl wait --for=condition=Ready pods --all`).
- No service answers from outside the cluster except through the gateway.
- QA-08: on a clean host, one documented command brings up a reachable instance within the response measure of the scenario; the `install` job of the CI checks it on a clean runner.
