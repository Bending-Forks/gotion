# Run the whole system

Gotion runs on one host with Docker Compose, or from the Kubernetes manifests on a cluster. The images, and how each is built, are in [Container images](../CONTRIBUTING.md#container-images); the servers the services run against during development, in [Development environment](../CONTRIBUTING.md#development-environment).

## On Windows

Gotion runs in Linux containers, so on Windows it needs Docker Desktop on WSL 2: Windows Home has no other backend for it, and on Windows Pro WSL 2 is what Docker Desktop picks unless told to use Hyper-V. Install both once, from a PowerShell run as administrator, then restart Windows, open Docker Desktop and wait until its engine is running:

```powershell
wsl --install
winget install Docker.DockerDesktop
```

`wsl --install` also installs Ubuntu, the Linux distribution where the Kubernetes installation runs. Docker Desktop may leave its WSL integration off: turn it on for Ubuntu in *Settings > Resources > WSL integration*, then *Apply & restart*. Go and Node.js are not needed to run Gotion, only to develop it.

The scripts of `deploy/` are shell scripts. `.gitattributes` checks them and every other text file of `deploy/` out with LF line endings even under `core.autocrlf`, since `install.sh` reads the manifests too. Git Bash, which comes with Git for Windows, runs them along with an OpenSSL that makes Ed25519 keys. With Docker Compose, run the commands of [The whole system with Docker Compose](#the-whole-system-with-docker-compose) from Git Bash as they are.

For the [one-command installation](#one-command-installation) on Kubernetes, `install.ps1` takes the place of `install.sh`, from the root of the repository, with the same options (`--build`, `--tag <commit>` and so on):

```powershell
powershell -ExecutionPolicy Bypass -File deploy\kubernetes\install.ps1
```

`-ExecutionPolicy Bypass` is there because by default Windows runs no PowerShell script. `install.ps1` first checks that the scripts and manifests of `deploy/kubernetes/` have LF line endings, that WSL 2 has a Linux distribution of its own, that Docker Desktop is running and that its WSL integration reaches that distribution. When one of them is missing, it says how to add it and stops before it changes anything. Then it runs `install.sh` in the distribution: the default one of WSL, or the one named by `GOTION_WSL_DISTRO`. WSL sees only the Windows variables that `WSLENV` names, so `install.ps1` adds to it `GHCR_USERNAME`, `GHCR_TOKEN`, `GOTION_ADMIN_EMAIL` and `GOTION_ADMIN_PASSWORD` when they are set. The browser of Windows reaches Gotion at <https://localhost>. The commands that follow the installation, such as the ones that read the administrator password, run in WSL (`wsl`), where `install.sh` keeps the `kind` and `kubectl` it downloaded.

## The whole system with Docker Compose

`deploy/compose/compose.yaml` runs all of Gotion on one host: every service, the gateway and the client, built from their Dockerfiles, on the Kafka and PostgreSQL servers of [`compose.yaml`](../CONTRIBUTING.md#development-environment), in an instance of their own, `gotion-system`, next to the development one. From the root of the repository:

```sh
deploy/compose/secrets.sh
docker compose -f deploy/compose/compose.yaml up -d --build
```

Then open <http://localhost:8080>, as `localhost`: the gateway refuses a WebSocket from any other origin than its `PUBLIC_ORIGIN`.

`secrets.sh` writes `deploy/compose/.env`, which git ignores and Compose reads: a random password for each database, and the Ed25519 key pair of the sign-in token, the private key for Account and the public one for the gateway. It needs an OpenSSL that makes Ed25519 keys, 1.1.1 or later: the `openssl` of macOS is LibreSSL, which cannot, so on a Mac put the one of Homebrew first in `PATH` (`brew install openssl`, then `export PATH="$(brew --prefix openssl)/bin:$PATH"`). It keeps a file that already exists, since a server takes its password only on its first start and a new key would sign every user out. Every worktree shares the instance and its volumes, so they share the file too: it lives in the main checkout, and in a worktree `deploy/compose/.env` is a link to it.

During development, `SENTRY_DSN_GO` and `SENTRY_DSN_EDITING` in that file send the errors of the services to Sentry ([Development environment](../CONTRIBUTING.md#development-environment)). `secrets.sh` writes neither and the Kubernetes manifests set no DSN, so an installation sends nothing.

Only the client is published, on 127.0.0.1: its nginx serves the static files and forwards `/v1` to the gateway, as the Ingress does on Kubernetes, so the client and the API share one origin and the services are reachable only through the gateway. Each service runs its migrations when it starts and restarts if it fails. Once it is up, `cd deploy/compose && GOTION_URL=http://localhost:8080 node --test --test-concurrency=1 "tests/*.test.mjs"` runs the authorization matrix and the cross-service cascade tests against it. `--test-concurrency=1` runs one file at a time because `cascades.test.mjs` stops and restarts consumer containers; only run the cascade tests against the shared `gotion-system` instance when no other session or worktree is using it. To run them in isolation, start a second instance with its own project name and port prefix (below) and pass the same `COMPOSE_PROJECT_NAME` and matching `GOTION_URL`, for example `COMPOSE_PROJECT_NAME=gotion-cascades GOTION_PORT_PREFIX=4 docker compose -f deploy/compose/compose.yaml up -d --build` followed by `cd deploy/compose && COMPOSE_PROJECT_NAME=gotion-cascades GOTION_URL=http://localhost:48080 node --test --test-concurrency=1 "tests/*.test.mjs"`.

Run the report's acceptance scenarios once the Compose services are ready. From the repository root, enter `deploy/compose/tests/gherkin` and run `GOWORK=off go test -count=1 -v ./...` with Go 1.26 or later. For a named project, pass its `COMPOSE_PROJECT_NAME` and the published origin as `GOTION_URL`.

The browser tests drive the client in Chromium with Playwright against the same system. After `npm ci` at the root, download the browser once with `npx playwright install chromium` (add `--with-deps` on Debian or Ubuntu for its system libraries; the CI downloads only the headless shell, with `--only-shell`, which is enough without `--headed` and the trace viewer), then run `cd deploy/compose && GOTION_URL=http://localhost:8080 npx playwright test -c tests/browser`; for a named project, pass its `COMPOSE_PROJECT_NAME` too, since the tests read the metrics of Editing inside it. One of them checks that the measures counted by Editing equal those its two browsers send, so it fails while anyone else has a page open on the same instance: run them on an instance of their own, for example `COMPOSE_PROJECT_NAME=gotion-browser GOTION_PORT_PREFIX=5 docker compose -f deploy/compose/compose.yaml up -d --build` followed by `cd deploy/compose && COMPOSE_PROJECT_NAME=gotion-browser GOTION_URL=http://localhost:58080 npx playwright test -c tests/browser`. `--headed` shows the browsers, and `npx playwright show-trace` opens the trace a failed test leaves in `tests/browser/test-results/`.

`docker compose -f deploy/compose/compose.yaml down` stops the system and keeps the data, `down -v` deletes the data too: delete the `.env` of the main checkout only together with the data, or the servers keep passwords the services no longer have.

`COMPOSE_PROJECT_NAME` and `GOTION_PORT_PREFIX` run a second instance, as with [`compose.yaml`](../CONTRIBUTING.md#development-environment), with the same `.env`: its servers take the same passwords, so to start one instance afresh, `down -v` it alone and keep the file. A browser sends the sign-in cookie to every port of `localhost`, so sign in to a second instance from another browser profile. A second clone of the repository, unlike a worktree, has a `.env` of its own: give it its own `COMPOSE_PROJECT_NAME` too, or it opens the volumes of the first with other passwords.

## Kubernetes

`deploy/kubernetes/` holds the Kubernetes manifests, built with Kustomize, which is part of `kubectl`. They run Kafka with its topics and the five PostgreSQL servers, each as a StatefulSet with its own volume, Editing as a StatefulSet of two replicas (`N = 2`, `editing-0` and `editing-1`) behind a headless Service, and Account, Membership, Discussion, Notification, the gateway and the client, each as a Deployment behind a Service, in the namespace `gotion` of a single-node cluster such as [kind](https://kind.sigs.k8s.io/). The monitoring stack runs there too: Prometheus as a StatefulSet with its own volume, Grafana as a Deployment ([Monitoring](#monitoring)).

### One-command installation

On a clean Linux host with only Docker, one command from the root of the repository brings up a reachable Gotion instance with an initial administrator account:

```sh
deploy/kubernetes/install.sh
```

Choose how to supply the seven Gotion images with the options below. For an existing installation, check [Upgrade](#upgrade) first.

| Options for `deploy/kubernetes/install.sh` | Image source | When to use it |
| --- | --- | --- |
| None | GHCR, using the full commit ID of the checkout | Install the published version of the code you checked out. |
| `--tag <commit>` | GHCR, using the exact tag you specify | Install a specific published commit with its matching manifests. |
| `--build` | Local build, tagged by the contents of all seven images | Try a branch or uncommitted changes before publication. |
| `--build --tag <tag>` | Local build, using the tag you specify | Give the build a known tag. Use a fresh tag for each build so Kubernetes rolls out the new images. |
| `--local` | Local Docker images tagged with the checkout commit, or the pinned tag without Git | Install images you already built for this checkout. |
| `--local --tag <tag>` | Local Docker images with the exact tag you specify | Load an existing build by name, as the CI does. |

With no image options, `install.sh` checks that all seven images are on GHCR. If publication is incomplete, it tries earlier commits in the local history, newest first, and reports the tag it uses. It stops at the first change outside `docs/`, the root `README.md` and `CONTRIBUTING.md`, and the root `.claude/` directory. If no matching set is available, the installer stops before changing the cluster. Check access to GHCR, wait for `publish` to finish or use `--build` to include local changes.

When Git or the checkout metadata is absent, the installer prints and uses the tag pinned in `deploy/kubernetes/kustomization.yaml`. An explicit `--tag` takes precedence in every mode.

If `kind` or `kubectl` is not on `PATH`, the script downloads a pinned release into `${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin` (override with `GOTION_BIN_DIR`) and checks its SHA-256 checksum. If `curl` or an Ed25519-capable `openssl` is missing from the host, `install.sh` and `secrets.sh` fall back to pinned Docker helper images (`curlimages/curl` and `alpine/openssl`) so no tool beyond Docker is required.

The command creates the single-node `kind` cluster `gotion` (or validates and reuses an existing `kind` cluster that already maps `containerPort: 30443`, probing its actual published host address), runs `deploy/kubernetes/secrets.sh` to create namespace `gotion`, the database passwords, the Ed25519 sign-in key pair and the self-signed Ingress certificate, copies only the TLS certificate and key into namespace `traefik`, installs [Traefik](https://traefik.io/) from `deploy/kubernetes/traefik/` with the file provider, zero Kubernetes API RBAC (so Traefik cannot read Account's `token` Secret or any other Secret in `gotion`), and a pod-template TLS checksum annotation so replacing `secret/tls` rolls Traefik out cleanly, applies `deploy/kubernetes/` with one tag for all seven Gotion images, waits within 600 s until Kafka topics, every StatefulSet and Deployment (after automatic schema migrations) and HTTPS through Traefik answer, and persists and verifies the initial administrator account (`admin@gotion.local` by default, with a random password saved in `secret/initial-admin` before registration, verified with HTTPS sign-in and a workspace entry with role `Admin` on every run). Re-running the command on a `kind` cluster created by `install.sh` keeps the cluster, its volumes, its Secrets, its installed host and port (recovering the host from the Ingress or retained TLS certificate), and the initial administrator account; incompatible clusters without the `30443` port mapping, mismatched retained TLS certificates, and conflicting `--host`, `--port` or initial administrator overrides are rejected before any cluster change is applied.

```sh
# Pull with an explicit GHCR token (creates imagePullSecret ghcr, e.g. for private forks or higher rate limits)
GHCR_TOKEN='<token>' deploy/kubernetes/install.sh --tag <commit>

# Custom DNS hostname, port and administrator credentials (updates PUBLIC_ORIGIN, Ingress host and TLS cert together)
GOTION_ADMIN_PASSWORD='<8-to-128-char-password>' deploy/kubernetes/install.sh --host gotion.local --port 8443 --admin-email ops@gotion.local
```

With `--local` or `--build`, the script loads all seven `ghcr.io/bending-forks/gotion/<name>:<tag>` images from local Docker into the `kind` node before applying the manifests and sets `imagePullPolicy: Never` in a temporary Kustomize overlay so checked-in files stay untouched. Without `--tag`, `--build` derives an immutable `local-<hash>` tag from the SHA-256 of the seven built image IDs so re-running `--build` after source changes rolls out the updated pods. `--host` accepts a DNS hostname (normalized to lowercase; IP literals are rejected), `--cluster <name>` changes the `kind` cluster name (default `gotion`) and `--timeout <seconds>` bounds the end-to-end installation and readiness deadline (default `600`). For `localhost`, `kind` binds the host port on `127.0.0.1`; for any other `--host`, it binds `0.0.0.0`.

Once the command finishes, read the generated administrator password, save the Ingress TLS certificate or remove the cluster. If `install.sh` downloaded `kubectl` or `kind` into the cache directory because they were absent from your `PATH`, either add `${GOTION_BIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin}` to `PATH` first or run the full binary paths printed at the end of `install.sh`:

```sh
export PATH="${GOTION_BIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin}:$PATH"  # only when install.sh downloaded kind or kubectl
kubectl --context kind-gotion get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d; echo
kubectl --context kind-gotion get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt
kind delete cluster --name gotion
```

The `install` job of the CI runs the same command on a clean runner, with the images of the commit and `--local`, then a smoke test through the HTTPS entry point: a new user registers, signs in and opens the root page of their first workspace. To run it on an installation, with Node.js 24 and the certificate saved above:

```sh
GOTION_URL=https://localhost NODE_EXTRA_CA_CERTS=gotion.crt node --test --test-force-exit deploy/kubernetes/smoke.test.mjs
```

### Backup and restore

`deploy/kubernetes/backup.sh` backs up the data of an installation and puts it back. Run it from the root of the repository, with `KUBECTL_CONTEXT` naming the context of the cluster (`kind-gotion` for the one `install.sh` creates), or with `kubectl` pointing at it, a context the run keeps even if the current one changes meanwhile:

```sh
deploy/kubernetes/backup.sh create <dir>   # <dir> must not exist yet
deploy/kubernetes/backup.sh restore <dir>
```

`create` writes into the new folder `<dir>` a dump of each of the five databases (`<service>.dump`, in the custom format of `pg_dump`), the email and password of the initial administrator (`initial-admin/`) and, last, the tag of the images (`tag`), so a folder without `tag` is an incomplete backup, which `restore` refuses. The folder holds the data of every user and the password of the administrator, so the script makes it readable only by you: keep it, and every copy of it, private. Kafka is not in the backup, and a new Kafka would hold none of the events still waiting to be read. So both commands stop Gotion while they work, for a minute or two: they stop the gateway, so that no request comes in, wait until every consumer group has read every event on Kafka, stop the services and the client, and start everything again at the end. Run `create` when nobody is using Gotion, for example at night from `cron` with a folder named after the date; a page left open in a browser joins its session again once Gotion is back.

`restore` replaces each database with its dump and `initial-admin` with the saved one, so the administrator signs in with the password of the backup, which `install.sh` checks on its next run. It reads every dump whole before it touches anything. If it fails once it has started replacing the databases, it leaves Gotion stopped, since the services would run on data from two different moments, and leaves the ConfigMap `backup-partial` in namespace `gotion`: until a `restore` succeeds, Gotion stays stopped and `create` refuses to run. Run `restore` again. On the installation the backup comes from, it takes the data back to the moment of the backup, and whatever was written since is lost. To restore onto a clean installation, install the commit of the backup first, with the `--host` and `--port` of the old installation. `install.sh` applies the manifests of its own checkout, so run it from a worktree of that commit, which may be older than `backup.sh`, and `backup.sh` from this checkout:

```sh
git worktree add ../gotion-backup "$(cat <dir>/tag)"
../gotion-backup/deploy/kubernetes/install.sh --tag "$(cat <dir>/tag)"
KUBECTL_CONTEXT=kind-gotion deploy/kubernetes/backup.sh restore <dir>
```

The backup keeps neither the key pair of the sign-in token, nor the certificate of the Ingress, nor the series of Prometheus or the password of Grafana, so on a new cluster everyone signs in again, the browsers have to trust the new certificate (`gotion.crt` above) and Grafana gets a new password. The services bring the data of a backup up to their schema when they start, so a backup also goes onto a later commit than its own, but never onto an earlier one; `restore` warns when the tags differ. Before release 1.0.0, Account, Membership and Editing replaced their migrations with one file of the final schema each, and a backup does not cross that change: one taken on a commit without `services/editing/migrations/1797358760007_schema.sql` (`git cat-file -e <tag>:services/editing/migrations/1797358760007_schema.sql` fails) records migrations that the commits with the file no longer have, and Editing refuses to start on it. Such a backup, or an installation of such a commit, reaches a commit with the file only through a clean installation, without its data.

Only one run at a time works on an installation: while it works, it holds the ConfigMap `backup-lock` in namespace `gotion`, and another run refuses to start. Before stopping a workload, it saves its replicas in the annotation `gotion.dev/backup-replicas`. If the process is killed, Gotion may stay stopped and the lock stays behind: once no other run is working, delete it (`kubectl delete configmap backup-lock --namespace gotion`, in the context of the installation) and run the command again, `create` with a new folder and `restore` with the same backup, which first starts every workload with the replicas saved on it. Neither `install.sh` nor the commands that apply the manifests know about the lock, and applying `editing.yaml` starts Editing again: don't run them while `backup.sh` works or while `backup-partial` is there.

The `install` job of the CI checks that a backup restored on a clean installation gives the same data back. After the smoke and monitoring tests, `deploy/kubernetes/tests/restore.mjs seed` writes data that each of the five services keeps, and `backup.sh create` backs it up. Then the job deletes the cluster, installs again, runs `backup.sh restore` and `install.sh` once more, and fails unless the same users read the same data as before (`restore.mjs read`).

### Upgrade

**Check the current tag before upgrading.** Commit `dae264e` consolidated the migrations of Account, Membership and Editing. Installations from before that change (including the old default `c58e3f4`) cannot upgrade in place or restore their backups across it. Moving past it requires empty databases and loses the existing data.

An upgrade moves the whole system to one tag, a commit of `main` for which `publish` has pushed all seven images. It never upgrades one service at a time: the client and Editing share the CRDT and change together (ADR-04). Take a backup first, then check out the new commit, since `install.sh` applies the manifests of its own checkout, and install its tag on the same cluster, with the same `--cluster`, `--host` and `--port`:

```sh
KUBECTL_CONTEXT=kind-gotion deploy/kubernetes/backup.sh create <dir>
git checkout <commit>
deploy/kubernetes/install.sh --tag <commit>
```

`install.sh` keeps the cluster, its volumes, the Secrets and `initial-admin`, applies the manifests with the new tag, and waits until every rollout is done and the administrator signs in; each service migrates its schema when it starts. On another cluster, change every `newTag` of `kustomization.yaml` and run the commands of [Applying the manifests to an existing cluster](#applying-the-manifests-to-an-existing-cluster). Migrations only go forward, so going back means a clean installation of the old tag and a restore of the backup taken before the upgrade, as in [Backup and restore](#backup-and-restore), which loses whatever was written since.

A new major version of PostgreSQL cannot open the data of the old one. If the new commit changes the major version in `deploy/kubernetes/postgres/postgres.yaml` (`git diff <old commit> <new commit> -- deploy/kubernetes/postgres/postgres.yaml` shows it), the upgrade goes through a clean installation instead. With the default cluster name and context, and the same `--host` and `--port` as before:

```sh
KUBECTL_CONTEXT=kind-gotion deploy/kubernetes/backup.sh create <dir>
git checkout <commit>
kind delete cluster --name gotion
deploy/kubernetes/install.sh --tag <commit>
KUBECTL_CONTEXT=kind-gotion deploy/kubernetes/backup.sh restore <dir>
```

### Applying the manifests to an existing cluster

From the root of the repository, with `kubectl` pointing at an existing cluster that already has an Ingress controller:

```sh
deploy/kubernetes/secrets.sh
kubectl delete job kafka-topics --namespace gotion --ignore-not-found
kubectl apply -k deploy/kubernetes
kubectl wait --namespace gotion --for=condition=Complete job/kafka-topics --timeout=300s  # returns once the topics exist
```

To install Traefik onto an existing cluster as well, create namespace `traefik` (`kubectl apply -f deploy/kubernetes/traefik/namespace.yaml`), copy the TLS certificate and key into `secret/tls` in namespace `traefik` (`kubectl create secret tls tls --namespace traefik --cert gotion.crt --key gotion.key`), and run `kubectl apply -k deploy/kubernetes/traefik` (updating `Host(\`localhost\`)` in `deploy/kubernetes/traefik/dynamic.yaml` if serving another host). Because `deploy/kubernetes/traefik/` exposes HTTPS on `NodePort` 30443, an existing `kind` cluster reaches `https://localhost` only if it was created with an `extraPortMappings` entry from `containerPort: 30443` to `hostPort: 443` (or to another port matching `PUBLIC_ORIGIN`); without that mapping, forward the Service (`kubectl port-forward --namespace traefik service/traefik 8443:443`) and set `PUBLIC_ORIGIN=https://localhost:8443` in the `gateway` ConfigMap of `kustomization.yaml`.

The same commands update an installation. They delete the Job `kafka-topics` first because Kubernetes refuses any change to the pod template of an existing Job, so an update that brings a new Kafka image would fail on the old one. The new Job finds the topics already there and leaves them as they are (`--if-not-exists`).

`secrets.sh` creates the Secret of each database, `<service>-db`, with the name of the service as user and database and a random password; `token`, the Ed25519 key pair of the sign-in token, whose private key only Account gets and whose public key only the gateway gets; `tls`, the certificate the Ingress serves, self-signed for `TLS_HOST` (`localhost` by default, validated as a DNS hostname) and valid for a year; and `grafana`, a random password for the `admin` of Grafana. Set `KUBECTL_CONTEXT` to target a specific context. When host `openssl` is missing or lacks Ed25519 support (such as macOS LibreSSL), `secrets.sh` falls back to the pinned `alpine/openssl` container via Docker. It keeps a Secret that already exists, since a server takes its password only on its first start and a new key would sign every user out. No credential is in the repository: `kubectl get secret account-db --namespace gotion -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d` prints one.

Inside the cluster Kafka is at `kafka:9092` and each database at `<service>-db:5432`, the same names as in Compose, and nothing is reachable from outside it. Editing answers REST requests on its headless Service at `editing:8080`, while the gateway opens each page's WebSocket on `editing-0.editing.gotion.svc.cluster.local.:8080` or `editing-1.editing.gotion.svc.cluster.local.:8080`, absolute names with the final dot, so that the resolver does not try the search domains of the host while an instance is down. A deleted or crashed Kafka or database pod comes back with its data on the volume of its StatefulSet, and a deleted Editing pod comes back under the same name (`editing-0` or `editing-1`) and replays its pages from `editing-db`; `kubectl delete namespace gotion` deletes the data too. The configuration of each service and of the gateway comes from a ConfigMap that `kustomization.yaml` generates, its credentials from the Secrets above.

On a cluster whose DNS domain is not `cluster.local`, give the gateway and Editing the names in that domain with an overlay, as `install.sh` does for `PUBLIC_ORIGIN`, change the targets of Editing in `monitoring/prometheus.yml` the same way, and the routes of `traefik/dynamic.yaml` if you install Traefik:

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - <path to deploy/kubernetes>
configMapGenerator:
  - name: editing
    behavior: merge
    literals:
      - EDITING_INSTANCES=http://editing-0.editing.gotion.svc.<domain>.:8080,http://editing-1.editing.gotion.svc.<domain>.:8080
  - name: gateway
    behavior: merge
    literals:
      - EDITING_INSTANCES=http://editing-0.editing.gotion.svc.<domain>.:8080,http://editing-1.editing.gotion.svc.<domain>.:8080
```

The Ingress is the only way in: over HTTPS, it leads `/v1` to the gateway and every other path to the client, and every Service in `gotion` is internal to the cluster. On an existing cluster with its own Ingress controller, `ingress.yaml` uses the cluster's default `IngressClass`; on `kind`, `install.sh` installs Traefik in the `traefik` namespace on `NodePort` 30443 mapped to the host HTTPS port through `extraPortMappings`, using the file provider with only `secret/tls` mounted and zero Kubernetes API RBAC so Account's signing key stays isolated, forwarding WebSockets with no extra setting. On a port other than 443, put it into `PUBLIC_ORIGIN` as well, or the gateway refuses the WebSocket of the client.

It answers at `https://localhost`, with a certificate that no browser trusts until you add it: `kubectl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt` saves it, a certificate for `localhost` only and no authority, for the certificates of the system or the browser, or for `curl --cacert gotion.crt`. To serve the instance at another host on an existing cluster, put its origin in `PUBLIC_ORIGIN`, in the ConfigMap of the gateway in `kustomization.yaml`, its name in the two `localhost` of `ingress.yaml`, and its certificate in `tls`: delete the Secret, then `kubectl create secret tls tls --namespace gotion --cert <file> --key <file>`.

Applying the manifests directly with `kubectl apply -k` uses the tag pinned in `kustomization.yaml`. To deploy a different published commit of `main` this way, change all seven `newTag` values together. The seven packages on GHCR are public, so the cluster can pull them without credentials. For private packages, pass `GHCR_TOKEN` (with `read:packages`) to `install.sh`. For unpublished commits, use `deploy/kubernetes/install.sh --build` or build each image under `ghcr.io/bending-forks/gotion/<name>:<tag>` and pass `--local --tag <tag>`.

### Monitoring

Every installation runs Prometheus and Grafana in `gotion`, with no extra step. Prometheus (`prometheus.yaml`) pulls `/metrics` of every service and of the gateway every 15 s, and of each instance of Editing by its absolute name, as the targets of `monitoring/prometheus.yml` list them; it keeps 30 days of series on its 2 GiB volume, fewer if they pass 1.5 GiB. Prometheus also evaluates the rules of the SLOs of QA-01 to QA-04 (`monitoring/slos.yml`). Grafana (`grafana.yaml`) has Prometheus as its only data source (`monitoring/datasources.yaml`) and keeps no data: it loads its configuration from the files at every start, so a change made in its pages is lost when the pod restarts. In the folder Gotion it has the dashboard Gotion SLOs (`monitoring/slos.json`), with the SLI and the error budget of each SLO over 30 days, and the two alerts of `monitoring/alerts.yaml`, SLO fast burn and SLO slow burn, which fire for an SLO that spends its error budget too fast. No contact point is configured, so a firing alert shows only in the Alerting pages of Grafana and on the dashboard; to be notified, add a contact point and a notification policy to `monitoring/alerts.yaml` in the format of Grafana's alerting provisioning, with any credential in an environment variable of the Deployment taken from a Secret. Neither has a way in from outside the cluster; reach them with a port forward, then open <http://localhost:3000> and sign in as `admin`:

```sh
kubectl --context kind-gotion get secret grafana --namespace gotion -o jsonpath='{.data.GF_SECURITY_ADMIN_PASSWORD}' | base64 -d; echo
kubectl --context kind-gotion port-forward --namespace gotion service/grafana 3000  # Grafana
kubectl --context kind-gotion port-forward --namespace gotion prometheus-0 9090    # Prometheus, at http://localhost:9090
```

The `install` job of the CI checks the stack after the smoke test: every target up, the four measures of the client (`editing_client_seconds`, sent through the HTTPS entry point as a browser sends them) in Prometheus, the data source of Grafana answering, the unit tests of the rules (`monitoring/slos.test.yml`, run by the `promtool` of the Prometheus pod), a value in every panel of the dashboard, an SLI for each SLO of the client, and both alerts firing for the SLO of the local render, which the test breaches on purpose with a hundred renders of 1 s. That SLO stays breached on the installation for the 30 days Prometheus keeps, so run the test only on an installation for testing. On an installation, with the certificate saved above:

```sh
GOTION_URL=https://localhost NODE_EXTRA_CA_CERTS=gotion.crt KUBECTL_CONTEXT=kind-gotion node --test --test-force-exit deploy/kubernetes/monitoring.test.mjs
```

### Chaos test

`deploy/kubernetes/tests/chaos.test.mjs` kills the process of `editing-0` while collaborators type on pages of both Editing instances, then checks that the pages of `editing-1` stayed writable, that no acknowledged edit was lost and that `editing-0` accepted edits again within 60 s, and prints the recovery split into detection, restart with replay and rejoin. It runs against the cluster of the current `kubectl` context, or of `KUBECTL_CONTEXT`, on `kind` with Docker and on Linux: it reaches the gateway through a NodePort Service on the address of the kind node, which only a Linux host reaches, and the kill comes from the node; it needs `npm ci` first, and seeds a new workspace on every run, so it can run again on the same cluster:

```sh
KUBECTL_CONTEXT=kind-gotion node --test "deploy/kubernetes/tests/*.test.mjs"
```

`CHAOS_SEED=<seed>` replays the seed a failed run printed, on a clean deployment, since the members of a seed exist only once. The kubelet waits longer before each restart of a container that crashed again within ten minutes (10 s, then 20 s, doubling up to five minutes), so a run soon after another measures a longer restart: wait ten minutes between runs, or delete the pod `editing-0` first.

## Load generator and reference dataset

`tests/load/cli.ts` populates a clean deployment (Docker Compose or Kubernetes) with a deterministic workspace and runs repeatable collaborative WebSocket workloads from a seed. The CLI defaults to 50 members, 10 000 pages and 1 000 000 blocks (including 10 hot pages of 500 blocks balanced across the Editing shards); the measured Kubernetes reference benchmark scales pages and blocks to 1/10 (50 members, 1 000 pages, 100 000 blocks and ten 500-block hot pages, ~117 MB in `editing-db`) to stay within `editing-db`'s `1Gi` volume and `256Mi` RAM limits (full results and commands in [`tests/load/results/README.md`](../tests/load/results/README.md)). Match `--shards` to the deployment's Editing instance count (`1` for Docker Compose, `2` for Kubernetes, the default). From the root of the repository, after `npm install`:

```sh
# 1. Inspect the deterministic plan without contacting a server
node tests/load/cli.ts plan --seed 1 --shards 2

# 2. Fast demo seed on Docker Compose (few seconds; 5 members, 30 pages, 1 500 blocks, 2 hot pages of 500 blocks)
node tests/load/cli.ts seed --url http://localhost:8080 --seed demo-1 --shards 1 \
  --members 5 --pages 30 --blocks 1500 --hot-pages 2 --hot-page-blocks 500 \
  --out /tmp/dataset.json

# 3. Measured Kubernetes reference benchmark seed (50 members, 1 000 pages, 100 000 blocks, 10 hot pages of 500 blocks; ~7 min; use https://localhost:8443 if installed with --port 8443)
NODE_EXTRA_CA_CERTS=gotion.crt node tests/load/cli.ts seed --url https://localhost --seed bench-ref-1 --shards 2 \
  --members 50 --pages 1000 --blocks 100000 --hot-pages 10 --hot-page-blocks 500 \
  --concurrency 8 --out /tmp/dataset-k8s.json

# 4. Full CLI-default seed on Docker Compose (50 members, 10 000 pages, 1 000 000 blocks; ~20 min locally)
node tests/load/cli.ts seed --url http://localhost:8080 --seed ref-1 --shards 1 \
  --concurrency 8 --out /tmp/dataset.json

# 5. Print the Admin credentials and first 500-block hot page from the manifest
jq '{workspace: .workspace.name, admin: (.members[0] | {email, password, role}), hotPage: .hotPages[0]}' /tmp/dataset.json

# 6. Timed collaborative workload (5 editors on the first hot page for 60 s at 2 ops/s each)
node tests/load/cli.ts load --manifest /tmp/dataset.json --editors 5 --duration 60 --rate 2 --seed 1

# 7. Fixed-count keystroke workload forwarding headless server ack latencies to Editing
node tests/load/cli.ts load --manifest /tmp/dataset.json --editors 5 --ops 25 --rate 10 \
  --edit-mode keystroke --send-measures --seed 1

# 8. Measured Kubernetes keystroke workload (60 s, 5 editors, 2 ops/s/editor, forwarding acks; use https://localhost:8443 if installed with --port 8443)
NODE_EXTRA_CA_CERTS=gotion.crt node tests/load/cli.ts load --url https://localhost --manifest /tmp/dataset-k8s.json \
  --edit-mode keystroke --editors 5 --duration 60 --rate 2 --send-measures --seed bench-load-1

# 9. Seed and run a workload in one command (saving the manifest alongside)
node tests/load/cli.ts run --url http://localhost:8080 --seed smoke-1 --shards 1 \
  --members 5 --pages 20 --blocks 600 --hot-pages 1 --hot-page-blocks 200 \
  --editors 5 --ops 10 --manifest-out /tmp/dataset.json
```

To inspect a seeded workspace in the web client, open <http://localhost:8080> and sign in with the Admin credentials from `.members[0]` (or any Editor or Viewer in `.members`). Account automatically creates an empty personal `My workspace` for every registered user and the client opens that one first, so open the workspace switcher in the top-left corner and switch to `Reference workspace <tag>` to see the populated page tree and members. Leaving a hot page open while running `load` shows the simulated collaborators editing the page live over WebSocket.

Pass `--page-count <n>`, `--page-ids <id1,id2,...>` or `--shard <n>` to target multiple pages, explicit UUIDs or one Editing instance; `--send-measures` forwards only server `ack` latencies to Editing so browser paint metrics (`render`, `remoteRender` and `interactive`) stay unpolluted by headless runs. Use a fresh `--seed` (or reset the deployment with `down -v`) if you seed the same deployment more than once, since member emails are tagged by the seed. Against Docker Compose, pass `--url http://localhost:8080 --shards 1`; against the Kubernetes deployment in `deploy/kubernetes/` (which runs Editing as a two-replica StatefulSet, `editing-0` and `editing-1`), save the Ingress certificate above and run with `NODE_EXTRA_CA_CERTS=gotion.crt` and `--url https://localhost --shards 2` (or omit `--shards`, which defaults to `2`). The modules under `tests/load/` also export `planDataset`, `seedDataset`, `runWorkload` and `openCollaborator` from `tests/load/index.ts` for the chaos and benchmark scripts.
