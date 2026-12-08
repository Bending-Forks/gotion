# gotion

🗒️ Self hosted Notion clone.

The report is published at <https://bending-forks.github.io/gotion/>.

## Run the report locally

The report is a plain [Jekyll](https://jekyllrb.com/) site with no Gemfile and no plugins, so only Ruby and the `jekyll` gem are needed:

```sh
gem install jekyll
jekyll serve --source docs --livereload
```

Then open <http://127.0.0.1:4000/gotion/>. The `/gotion` path comes from `baseurl` in `docs/_config.yml`, the same path GitHub Pages serves it under.

## Build and test

The services need Go 1.26 or later and Node.js 24, from 24.15. From the root of the repository:

```sh
npm install
go vet $(go list -m -f '{{.Dir}}/...')
go build $(go list -m -f '{{.Dir}}/...')
go test -race $(go list -m -f '{{.Dir}}/...')
npm run build -w services/editing -w packages/crdt
npm test -w services/editing -w packages/crdt
```

`go.work` joins the Go modules into one workspace, but `./...` from the root does not reach into them, hence the list of modules; for a single one, use its path, as in `go test ./services/account/...`. The race detector of `-race`, which the CI runs too, needs a C compiler. Editing and the CRDT package run their TypeScript sources directly on Node.js, so `npm run build` only checks their types.

## Container images

Every service, the gateway and the client has an image of its own, built from the root of the repository: a Go service needs the chassis through `go.work`, Editing and the client their npm workspaces. The Go services share `services/go.Dockerfile`, which takes the service as a build argument; Editing and the client have their own `Dockerfile`:

```sh
docker build -f services/go.Dockerfile --build-arg SERVICE=account -t gotion/account .
docker build -f services/editing/Dockerfile -t gotion/editing .
docker build -f client/web/Dockerfile -t gotion/web .
```

Each image runs as a user other than root. Editing and the Go services listen on `PORT`, 8080 by default, and the client on 8080, fixed in `client/web/nginx.conf`. The gateway does not start without `TOKEN_PUBLIC_KEY`, the public key of the sign-in token in PEM, `PUBLIC_ORIGIN`, the origin the client is served from, such as `http://localhost:5173` behind the dev server of the client, and the base URL of each service it forwards to: `ACCOUNT_URL`, `MEMBERSHIP_URL`, `EDITING_URL`, `DISCUSSION_URL` and `NOTIFICATION_URL`, such as `http://account:8080`. Account does not start without `TOKEN_PRIVATE_KEY`, the private key of the sign-in token in PEM. Editing does not start without `DATABASE_URL`, `KAFKA_BROKERS` and `MEMBERSHIP_URL`, the base URL of Membership, which it asks for the role of a user its copy of the roles does not know yet. Account needs `MEMBERSHIP_URL` as well, to ask the role of a user before renaming or deleting a workspace. Membership needs `ACCOUNT_URL`, the base URL of Account, which it asks for the user of an email address before an invitation. On Kubernetes, `EDITING_INSTANCES` lists the base URL of each instance of Editing by ordinal, separated by commas, from `http://editing-0.editing:8080`; unset, as with Compose, the one instance is `EDITING_URL`. Editing reads the same variable, with the same value, to count the instances, and with more than one it takes its ordinal from the end of `HOSTNAME`, as the pod `editing-k` of a StatefulSet has it, and does not start without it. Nothing about the environment is inside: the configuration, such as `DATABASE_URL` and `KAFKA_BROKERS`, arrives as environment variables when the container starts. On every push to `main` the CI publishes all the images to GitHub Container Registry, tagged with the commit: `ghcr.io/bending-forks/gotion/<name>:<commit>`, with the name of the folder (`account`, …, `gateway`, `web`). A release adds its version to the image, `ghcr.io/bending-forks/gotion/<name>:<version>`, and the GitHub Release `<name>/v<version>` holds its changelog (*SemVer and releases* in the DevOps chapter of the report).

## Development environment

`compose.yaml` starts what the services run against during development and in the integration tests: Kafka in KRaft mode, with a topic for each upstream context (`account`, `membership`, `editing`, `discussion`), and one PostgreSQL server per service. The services themselves are not in it: `deploy/compose/` runs the whole system (below). From the root of the repository, with Docker Compose:

```sh
docker compose up -d
docker compose wait kafka-topics  # returns once the topics exist
```

| | From the host | From a container of the Compose |
| --- | --- | --- |
| Kafka | `localhost:9094` | `kafka:9092` |
| Account | `postgres://account:account@localhost:5433/account` | `account-db:5432` |
| Membership | `postgres://membership:membership@localhost:5434/membership` | `membership-db:5432` |
| Editing | `postgres://editing:editing@localhost:5435/editing` | `editing-db:5432` |
| Discussion | `postgres://discussion:discussion@localhost:5436/discussion` | `discussion-db:5432` |
| Notification | `postgres://notification:notification@localhost:5437/notification` | `notification-db:5432` |

Each user owns its server, so an integration test can create and drop its own databases there: the ones of Editing take their server from `TEST_DATABASE_URL`, and those of its Kafka adapters also create and delete their own topics on the brokers of `TEST_KAFKA_BROKERS`, as in `TEST_DATABASE_URL=postgres://editing:editing@localhost:5435/editing TEST_KAFKA_BROKERS=localhost:9094 npm test -w services/editing`; each one is skipped without what it needs. The ones of the Go chassis do the same on the server of Account, and create and delete their own topics on Kafka: `TEST_DATABASE_URL=postgres://account:account@localhost:5433/account TEST_KAFKA_BROKERS=localhost:9094 go test ./packages/chassis/...`; each one is skipped without the server it needs. Those of Discussion take theirs from `TEST_DATABASE_URL` too: `TEST_DATABASE_URL=postgres://discussion:discussion@localhost:5436/discussion go test ./services/discussion/...`. So do those of Account, whose consumer also creates and deletes its own topics on Kafka: `TEST_DATABASE_URL=postgres://account:account@localhost:5433/account TEST_KAFKA_BROKERS=localhost:9094 go test ./services/account/...`. The ports listen only on 127.0.0.1 and each password equals the user name, so use this setup only on a development machine. `docker compose down` stops the containers and keeps the data in named volumes; `docker compose down -v` deletes the data too. The project is named `gotion`, so every checkout and worktree shares one instance: start it from any of them, and keep in mind that `down -v` empties it for all. To run a second instance beside it, give that one a name and a port prefix of its own: `COMPOSE_PROJECT_NAME=gotion-<task> GOTION_PORT_PREFIX=1 docker compose up -d` puts a 1 in front of every port on the host (15433, 19094), and the same variables stop it.

On rootless Podman, a Compose that goes through the Podman socket does not work yet: its containers inherit `oom_score_adj` 200 from `podman.service`, every `exec` into them fails, healthchecks included, and Kafka never becomes healthy.

## The whole system with Docker Compose

`deploy/compose/compose.yaml` runs all of Gotion on one host: every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of `compose.yaml`, in an instance of their own, `gotion-system`, next to the development one. From the root of the repository:

```sh
deploy/compose/secrets.sh
docker compose -f deploy/compose/compose.yaml up -d --build
```

Then open <http://localhost:8080>, as `localhost`: the gateway refuses a WebSocket from any other origin than its `PUBLIC_ORIGIN`. `secrets.sh` writes `deploy/compose/.env`, which git ignores and Compose reads: a random password for each database, and the Ed25519 key pair of the sign-in token, the private key for Account and the public one for the gateway. It needs an OpenSSL that makes Ed25519 keys, 1.1.1 or later: the `openssl` of macOS is LibreSSL, which cannot, so on a Mac put the one of Homebrew first in `PATH` (`brew install openssl`, then `export PATH="$(brew --prefix openssl)/bin:$PATH"`). It keeps a file that already exists, since a server takes its password only on its first start and a new key would sign every user out. Every worktree shares the instance and its volumes, so they share the file too: it lives in the main checkout, and in a worktree `deploy/compose/.env` is a link to it. Only the client is published, on 127.0.0.1: its nginx serves the static files and forwards `/v1` to the gateway, as the Ingress does on Kubernetes, so the client and the API share one origin and the services are reachable only through the gateway. Each service runs its migrations when it starts and restarts if it fails. `docker compose -f deploy/compose/compose.yaml down` stops the system and keeps the data, `down -v` deletes the data too: delete the `.env` of the main checkout only together with the data, or the servers keep passwords the services no longer have. `COMPOSE_PROJECT_NAME` and `GOTION_PORT_PREFIX` run a second instance, as with `compose.yaml`, with the same `.env`: its servers take the same passwords, so to start one instance afresh, `down -v` it alone and keep the file. A browser sends the sign-in cookie to every port of `localhost`, so sign in to a second instance from another browser profile. A second clone of the repository, unlike a worktree, has a `.env` of its own: give it its own `COMPOSE_PROJECT_NAME` too, or it opens the volumes of the first with other passwords.

## Kubernetes

`deploy/kubernetes/` holds the Kubernetes manifests, built with Kustomize, which is part of `kubectl`. They run Kafka with its topics and the five PostgreSQL servers, each as a StatefulSet with its own volume, and Account, Membership, Discussion, Notification, the gateway and the client, each as a Deployment behind a Service, in the namespace `gotion` of a single-node cluster such as [kind](https://kind.sigs.k8s.io/). Editing is not in them yet. From the root of the repository, with `kubectl` pointing at the cluster:

```sh
deploy/kubernetes/secrets.sh
kubectl delete job kafka-topics --namespace gotion --ignore-not-found
kubectl apply -k deploy/kubernetes
kubectl wait --namespace gotion --for=condition=Complete job/kafka-topics --timeout=300s  # returns once the topics exist
```

The same commands update an installation. They delete the Job `kafka-topics` first because Kubernetes refuses any change to the pod template of an existing Job, so an update that brings a new Kafka image would fail on the old one. The new Job finds the topics already there and leaves them as they are (`--if-not-exists`).

`secrets.sh` creates the Secret of each database, `<service>-db`, with the name of the service as user and database and a random password; `token`, the Ed25519 key pair of the sign-in token, whose private key only Account gets and whose public key only the gateway gets; and `tls`, the certificate the Ingress serves, self-signed for `localhost` and valid for a year. Like the one of Compose, it needs an OpenSSL that makes Ed25519 keys. It keeps a Secret that already exists, since a server takes its password only on its first start and a new key would sign every user out. No credential is in the repository: `kubectl get secret account-db --namespace gotion -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d` prints one. Inside the cluster Kafka is at `kafka:9092` and each server at `<service>-db:5432`, the same names as in Compose, and nothing is reachable from outside it. A pod that is deleted or crashes comes back with its data, which stays on the volume of its StatefulSet; `kubectl delete namespace gotion` deletes the data too.

The Ingress is the only way in: over HTTPS, it leads `/v1` to the gateway and every other path to the client, and every Service is internal to the cluster. It needs an Ingress controller installed as the default class of the cluster and listening on port 443 of the host (on kind, through the `extraPortMappings` of the cluster); on another port, put it into `PUBLIC_ORIGIN` as well, or the gateway refuses the WebSocket of the client. The manifests do not install one: the one-command installation is to bring Traefik, which is maintained and forwards that WebSocket with no extra setting. It answers at `https://localhost`, with a certificate that no browser trusts until you add it: `kubectl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt` saves it, a certificate for `localhost` only and no authority, for the certificates of the system or the browser, or for `curl --cacert gotion.crt`. To serve the instance at another host, put its origin in `PUBLIC_ORIGIN`, in the ConfigMap of the gateway in `kustomization.yaml`, its name in the two `localhost` of `ingress.yaml`, and its certificate in `tls`: delete the Secret, then `kubectl create secret tls tls --namespace gotion --cert <file> --key <file>`. The images are those the CI publishes for a commit of `main`, all with the tag `kustomization.yaml` names, so one commit names the whole system; to run another commit, change every `newTag` there. A cluster pulls them without credentials only once the seven packages on GHCR are public, which an admin of the organization sets in the settings of each package; while they are private, on kind build each image (see Container images) from a checkout of the commit that the tag names, under the name and tag the manifests use, such as `ghcr.io/bending-forks/gotion/account:<tag>`, and load it with `kind load docker-image`, as the CI does. The configuration of each Deployment comes from a ConfigMap that `kustomization.yaml` generates, its credentials from the Secrets above.

## Contributing

Run `npm install` once after cloning: it installs the dependencies of the npm workspaces and the git hooks (through [husky](https://typicode.github.io/husky/)) that check every commit title against [Conventional Commits](https://www.conventionalcommits.org/) and refuse to delete a remote branch with open pull requests into or out of it.

With Claude Code, the project settings (`.claude/settings.json`) turn on two plugins. Install Superpowers once for your user and disable it there, so that it runs in every checkout and worktree of Gotion and nowhere else:

```sh
claude plugin install superpowers@claude-plugins-official
claude plugin disable superpowers@claude-plugins-official --scope user
```

An install with `--scope project` is bound to the path of one folder, so it stops working when the worktree moves and never reaches the others. The `humanizer` plugin comes from its own marketplace: Claude Code offers to install it when you trust the folder, or install it for your user with `claude plugin marketplace add blader/humanizer && claude plugin install humanizer@humanizer`.

The agent sessions take their private variables, such as the Notion token and user that the `task-batch` skill needs, from `.agents/local.env` in the main checkout, which git ignores: copy `.agents/local.env.example` there and fill it in. A hook in `.claude/settings.json` loads it at the start of every Claude Code session in the checkout or in one of its worktrees, and nowhere else. Codex and agy have no such hook: start them from a shell that loaded the file, with `set -a; . <main checkout>/.agents/local.env; set +a`.
