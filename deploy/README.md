# Run the whole system

Gotion runs on one host with Docker Compose, or from the Kubernetes manifests on a cluster. The images, and how each is built, are in [Container images](../README.md#container-images); the servers the services run against during development, in [Development environment](../README.md#development-environment).

## The whole system with Docker Compose

`deploy/compose/compose.yaml` runs all of Gotion on one host: every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of [`compose.yaml`](../README.md#development-environment), in an instance of their own, `gotion-system`, next to the development one. From the root of the repository:

```sh
deploy/compose/secrets.sh
docker compose -f deploy/compose/compose.yaml up -d --build
```

Then open <http://localhost:8080>, as `localhost`: the gateway refuses a WebSocket from any other origin than its `PUBLIC_ORIGIN`.

`secrets.sh` writes `deploy/compose/.env`, which git ignores and Compose reads: a random password for each database, and the Ed25519 key pair of the sign-in token, the private key for Account and the public one for the gateway. It needs an OpenSSL that makes Ed25519 keys, 1.1.1 or later: the `openssl` of macOS is LibreSSL, which cannot, so on a Mac put the one of Homebrew first in `PATH` (`brew install openssl`, then `export PATH="$(brew --prefix openssl)/bin:$PATH"`). It keeps a file that already exists, since a server takes its password only on its first start and a new key would sign every user out. Every worktree shares the instance and its volumes, so they share the file too: it lives in the main checkout, and in a worktree `deploy/compose/.env` is a link to it.

Only the client is published, on 127.0.0.1: its nginx serves the static files and forwards `/v1` to the gateway, as the Ingress does on Kubernetes, so the client and the API share one origin and the services are reachable only through the gateway. Each service runs its migrations when it starts and restarts if it fails. Once it is up, `cd deploy/compose && GOTION_URL=http://localhost:8080 node --test --test-concurrency=1 "tests/*.test.mjs"` runs the authorization matrix and the cross-service cascade tests against it. `--test-concurrency=1` runs one file at a time because `cascades.test.mjs` stops and restarts consumer containers; only run the cascade tests against the shared `gotion-system` instance when no other session or worktree is using it. To run them in isolation, start a second instance with its own project name and port prefix (below) and pass the same `COMPOSE_PROJECT_NAME` and matching `GOTION_URL`, for example `COMPOSE_PROJECT_NAME=gotion-cascades GOTION_PORT_PREFIX=4 docker compose -f deploy/compose/compose.yaml up -d --build` followed by `cd deploy/compose && COMPOSE_PROJECT_NAME=gotion-cascades GOTION_URL=http://localhost:48080 node --test --test-concurrency=1 "tests/*.test.mjs"`.

Run the report's acceptance scenarios once the Compose services are ready. From the repository root, enter `deploy/compose/tests/gherkin` and run `GOWORK=off go test -count=1 -v ./...` with Go 1.26 or later. For a named project, pass its `COMPOSE_PROJECT_NAME` and the published origin as `GOTION_URL`.

`docker compose -f deploy/compose/compose.yaml down` stops the system and keeps the data, `down -v` deletes the data too: delete the `.env` of the main checkout only together with the data, or the servers keep passwords the services no longer have.

`COMPOSE_PROJECT_NAME` and `GOTION_PORT_PREFIX` run a second instance, as with [`compose.yaml`](../README.md#development-environment), with the same `.env`: its servers take the same passwords, so to start one instance afresh, `down -v` it alone and keep the file. A browser sends the sign-in cookie to every port of `localhost`, so sign in to a second instance from another browser profile. A second clone of the repository, unlike a worktree, has a `.env` of its own: give it its own `COMPOSE_PROJECT_NAME` too, or it opens the volumes of the first with other passwords.

## Kubernetes

`deploy/kubernetes/` holds the Kubernetes manifests, built with Kustomize, which is part of `kubectl`. They run Kafka with its topics and the five PostgreSQL servers, each as a StatefulSet with its own volume, Editing as a StatefulSet of two replicas (`N = 2`, `editing-0` and `editing-1`) behind a headless Service, and Account, Membership, Discussion, Notification, the gateway and the client, each as a Deployment behind a Service, in the namespace `gotion` of a single-node cluster such as [kind](https://kind.sigs.k8s.io/). From the root of the repository, with `kubectl` pointing at the cluster:

```sh
deploy/kubernetes/secrets.sh
kubectl delete job kafka-topics --namespace gotion --ignore-not-found
kubectl apply -k deploy/kubernetes
kubectl wait --namespace gotion --for=condition=Complete job/kafka-topics --timeout=300s  # returns once the topics exist
```

The same commands update an installation. They delete the Job `kafka-topics` first because Kubernetes refuses any change to the pod template of an existing Job, so an update that brings a new Kafka image would fail on the old one. The new Job finds the topics already there and leaves them as they are (`--if-not-exists`).

`secrets.sh` creates the Secret of each database, `<service>-db`, with the name of the service as user and database and a random password; `token`, the Ed25519 key pair of the sign-in token, whose private key only Account gets and whose public key only the gateway gets; and `tls`, the certificate the Ingress serves, self-signed for `localhost` and valid for a year. Like the one of Compose, it needs an OpenSSL that makes Ed25519 keys. It keeps a Secret that already exists, since a server takes its password only on its first start and a new key would sign every user out. No credential is in the repository: `kubectl get secret account-db --namespace gotion -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d` prints one.

Inside the cluster Kafka is at `kafka:9092` and each database at `<service>-db:5432`, the same names as in Compose, and nothing is reachable from outside it. Editing answers REST requests on its headless Service at `editing:8080`, while the gateway opens each page's WebSocket on `editing-0.editing:8080` or `editing-1.editing:8080`. A deleted or crashed Kafka or database pod comes back with its data on the volume of its StatefulSet, and a deleted Editing pod comes back under the same name (`editing-0` or `editing-1`) and replays its pages from `editing-db`; `kubectl delete namespace gotion` deletes the data too. The configuration of each service and of the gateway comes from a ConfigMap that `kustomization.yaml` generates, its credentials from the Secrets above.

The Ingress is the only way in: over HTTPS, it leads `/v1` to the gateway and every other path to the client, and every Service is internal to the cluster. It needs an Ingress controller installed as the default class of the cluster and listening on port 443 of the host (on kind, through the `extraPortMappings` of the cluster); on another port, put it into `PUBLIC_ORIGIN` as well, or the gateway refuses the WebSocket of the client. The manifests do not install one: the one-command installation is to bring Traefik, which is maintained and forwards that WebSocket with no extra setting.

It answers at `https://localhost`, with a certificate that no browser trusts until you add it: `kubectl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt` saves it, a certificate for `localhost` only and no authority, for the certificates of the system or the browser, or for `curl --cacert gotion.crt`. To serve the instance at another host, put its origin in `PUBLIC_ORIGIN`, in the ConfigMap of the gateway in `kustomization.yaml`, its name in the two `localhost` of `ingress.yaml`, and its certificate in `tls`: delete the Secret, then `kubectl create secret tls tls --namespace gotion --cert <file> --key <file>`.

The images are those the CI publishes for a commit of `main`, all with the tag `kustomization.yaml` names, so one commit names the whole system; to run another commit, change every `newTag` there. A cluster pulls them without credentials only once the seven packages on GHCR are public, which an admin of the organization sets in the settings of each package. While they are private, on kind build each image (see [Container images](../README.md#container-images)) from a checkout of the commit that the tag names, under the name and tag the manifests use, such as `ghcr.io/bending-forks/gotion/account:<tag>`, and load it with `kind load docker-image`, as the CI does.

## Load generator and reference dataset

`tests/load/cli.ts` populates a clean deployment (Docker Compose or Kubernetes) with the reference workspace (50 members, 10 000 pages and 1 000 000 blocks, including 10 hot pages of 500 blocks balanced across the Editing shards) and runs repeatable collaborative WebSocket workloads from a seed. Match `--shards` to the deployment's Editing instance count (`1` for Docker Compose, `2` for Kubernetes, the default). From the root of the repository, after `npm install`:

```sh
# 1. Inspect the deterministic plan without contacting a server
node tests/load/cli.ts plan --seed 1 --shards 2

# 2. Fast demo seed on Docker Compose (few seconds; 5 members, 30 pages, 1 500 blocks, 2 hot pages of 500 blocks)
node tests/load/cli.ts seed --url http://localhost:8080 --seed demo-1 --shards 1 \
  --members 5 --pages 30 --blocks 1500 --hot-pages 2 --hot-page-blocks 500 \
  --out /tmp/dataset.json

# 3. Full reference seed on Docker Compose (50 members, 10 000 pages, 1 000 000 blocks; ~20 min locally)
node tests/load/cli.ts seed --url http://localhost:8080 --seed ref-1 --shards 1 \
  --concurrency 8 --out /tmp/dataset.json

# 4. Print the Admin credentials and first 500-block hot page from the manifest
jq '{workspace: .workspace.name, admin: (.members[0] | {email, password, role}), hotPage: .hotPages[0]}' /tmp/dataset.json

# 5. Timed collaborative workload (5 editors on the first hot page for 60 s at 2 ops/s each)
node tests/load/cli.ts load --manifest /tmp/dataset.json --editors 5 --duration 60 --rate 2 --seed 1

# 6. Fixed-count keystroke workload forwarding headless server ack latencies to Editing
node tests/load/cli.ts load --manifest /tmp/dataset.json --editors 5 --ops 25 --rate 10 \
  --edit-mode keystroke --send-measures --seed 1

# 7. Seed and run a workload in one command (saving the manifest alongside)
node tests/load/cli.ts run --url http://localhost:8080 --seed smoke-1 --shards 1 \
  --members 5 --pages 20 --blocks 600 --hot-pages 1 --hot-page-blocks 200 \
  --editors 5 --ops 10 --manifest-out /tmp/dataset.json
```

To inspect a seeded workspace in the web client, open <http://localhost:8080> and sign in with the Admin credentials from `.members[0]` (or any Editor or Viewer in `.members`). Account automatically creates an empty personal `My workspace` for every registered user and the client opens that one first, so open the workspace switcher in the top-left corner and switch to `Reference workspace <tag>` to see the populated page tree and members. Leaving a hot page open while running `load` shows the simulated collaborators editing the page live over WebSocket.

Pass `--page-count <n>`, `--page-ids <id1,id2,...>` or `--shard <n>` to target multiple pages, explicit UUIDs or one Editing instance; `--send-measures` forwards only server `ack` latencies to Editing so browser paint metrics (`render`, `remoteRender` and `interactive`) stay unpolluted by headless runs. Use a fresh `--seed` (or reset the deployment with `down -v`) if you seed the same deployment more than once, since member emails are tagged by the seed. Against Docker Compose, pass `--url http://localhost:8080 --shards 1`; against the Kubernetes deployment in `deploy/kubernetes/` (which runs Editing as a two-replica StatefulSet, `editing-0` and `editing-1`), save the Ingress certificate above and run with `NODE_EXTRA_CA_CERTS=gotion.crt` and `--url https://localhost --shards 2` (or omit `--shards`, which defaults to `2`). The modules under `tests/load/` also export `planDataset`, `seedDataset`, `runWorkload` and `openCollaborator` from `tests/load/index.ts` for the chaos and benchmark scripts.
