# Kubernetes manifests

- Built with Kustomize, all in the namespace `gotion`; the commands that install and update them are in `deploy/README.md`, the conventions of the manifests in the `deployment` skill, the reasons in *Deployment* of `docs/devops.md`.
- `kafka.yaml` has Kafka and the Job `kafka-topics` that creates its topics. Each PostgreSQL server is a `<service>-db/` instance of `postgres/`, a StatefulSet with its own volume.
- `<name>.yaml` has the Deployment and the Service of each stateless service, of the gateway and of the client; `editing.yaml` has the StatefulSet (`replicas: 2`, pods `editing-0` and `editing-1`) and the headless Service of Editing; `ingress.yaml` has the Ingress, for the host `localhost`, the same as in `PUBLIC_ORIGIN` and in the certificate of `secrets.sh`: a new host changes all three. Their ConfigMaps come from the `configMapGenerator` of `kustomization.yaml`, with the same variables as `deploy/compose/compose.yaml`: a variable added to a service goes into both, except `EDITING_INSTANCES` (Kubernetes only, since Compose runs `N = 1`), which must match in both the `editing` and `gateway` ConfigMaps. What the Deployments of the Go services share (the user, the port with its probes, the resources and the container `securityContext`) is the one patch of `kustomization.yaml`: a new Go service joins its `target`.
- The images are the ones `publish` pushes to GHCR; `images` in `kustomization.yaml` gives all of them the same tag, a commit of `main`.
- No credential is in the repository: `secrets.sh` creates the Secret `<service>-db` of each database with a random password, `token` with the key pair of the sign-in token and `tls` with the certificate of the Ingress (`TLS_HOST`, default `localhost`), and keeps one that exists; set `KUBECTL_CONTEXT` to target a specific context.
- `traefik/` is a separate Kustomization in the `traefik` namespace (so `gotion` keeps only internal `ClusterIP` Services): a non-root Traefik Deployment (`runAsUser: 65532`, `readOnlyRootFilesystem: true`) listening on `:8443`, exposed through `NodePort` 30443 and registered as the cluster's default `IngressClass`.
- `install.sh` is the one-command installer on a single-node `kind` cluster: it downloads pinned `kind` and `kubectl` binaries (verified by SHA-256) into `GOTION_BIN_DIR` when missing from `PATH`, creates or reuses the cluster with `extraPortMappings` to `NodePort` 30443, optionally builds (`--build`) or loads (`--local`) local images via `kind load docker-image` before apply with `imagePullPolicy: Never`, installs `traefik/`, runs `secrets.sh`, applies a temporary Kustomize overlay without modifying checked-in files, waits for topics, rollouts and HTTPS reachability within `--timeout`, and registers the initial administrator account storing its credentials in `secret/initial-admin`. Unit tests live in `tests/install.test.mjs`.

## State

- Kafka with its topics, the five PostgreSQL servers, Account, Membership, Discussion, Notification, the gateway, the client and the Ingress are in place, and the `kubernetes` job of the CI starts the whole system on kind with the images of the pull request.

- Editing is in `editing.yaml` as a StatefulSet of two replicas (`editing-0` and `editing-1`) behind a headless Service, with `EDITING_INSTANCES` in the `editing` and `gateway` ConfigMaps of `kustomization.yaml`.

- The Traefik Ingress controller manifests (`traefik/`) and the one-command installer (`install.sh`, tested in `tests/install.test.mjs`) are in place, supporting a single GHCR tag as well as local image loading (`--local`) and local builds (`--build`), and creating the initial administrator account in `secret/initial-admin`.

- Missing: the NetworkPolicies that restrict the traffic between pods.

- Missing: public packages on GHCR, without which a cluster cannot pull the images: a setting of each package that an admin of the organization changes.
