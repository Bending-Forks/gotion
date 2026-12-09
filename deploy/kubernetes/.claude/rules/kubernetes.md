# Kubernetes manifests

- Built with Kustomize, all in the namespace `gotion`; the commands that install and update them are in `deploy/README.md`, the conventions of the manifests in the `deployment` skill, the reasons in *Deployment* of `docs/devops.md`.
- `kafka.yaml` has Kafka and the Job `kafka-topics` that creates its topics. Each PostgreSQL server is a `<service>-db/` instance of `postgres/`, a StatefulSet with its own volume.
- `<name>.yaml` has the Deployment and the Service of each stateless service, of the gateway and of the client; `editing.yaml` has the StatefulSet (`replicas: 2`, pods `editing-0` and `editing-1`) and the headless Service of Editing; `ingress.yaml` has the Ingress, for the host `localhost`, the same as in `PUBLIC_ORIGIN` and in the certificate of `secrets.sh`: a new host changes all three. Their ConfigMaps come from the `configMapGenerator` of `kustomization.yaml`, with the same variables as `deploy/compose/compose.yaml`: a variable added to a service goes into both, except `EDITING_INSTANCES` (Kubernetes only, since Compose runs `N = 1`), which must match in both the `editing` and `gateway` ConfigMaps. What the Deployments of the Go services share (the user, the port with its probes, the resources and the container `securityContext`) is the one patch of `kustomization.yaml`: a new Go service joins its `target`.
- The images are the ones `publish` pushes to GHCR; `images` in `kustomization.yaml` gives all of them the same tag, a commit of `main`.
- No credential is in the repository: `secrets.sh` creates the Secret `<service>-db` of each database with a random password, `token` with the key pair of the sign-in token and `tls` with the certificate of the Ingress, and keeps one that exists.

## State

- Kafka with its topics, the five PostgreSQL servers, Account, Membership, Discussion, Notification, the gateway, the client and the Ingress are in place, and the `kubernetes` job of the CI starts the whole system on kind with the images of the pull request.

- Editing is in `editing.yaml` as a StatefulSet of two replicas (`editing-0` and `editing-1`) behind a headless Service, with `EDITING_INSTANCES` in the `editing` and `gateway` ConfigMaps of `kustomization.yaml`.

- Missing: the NetworkPolicies that restrict the traffic between pods.

- Missing: the Ingress controller, Traefik, which the installation of QA-08 brings (ingress-nginx is retired).

- Missing: public packages on GHCR, without which a cluster cannot pull the images: a setting of each package that an admin of the organization changes.
