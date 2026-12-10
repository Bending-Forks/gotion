#!/usr/bin/env bash
# Installs Gotion onto a single-node kind cluster with Traefik, generates the database, token and TLS Secrets,
# applies the Kubernetes manifests, waits until Gotion answers over HTTPS and creates the initial administrator account.
# Requires only Docker (plus curl and openssl); downloads pinned kind and kubectl binaries when missing from PATH.
set -euo pipefail

KIND_VERSION="v0.33.0"
KUBECTL_VERSION="v1.37.4"
TRAEFIK_NODE_PORT="30443"

K8S_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$K8S_DIR/../.." && pwd)
BIN_DIR="${GOTION_BIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin}"

CLUSTER="gotion"
HOST="localhost"
PORT="443"
TAG=""
LOCAL_IMAGES=0
BUILD_IMAGES=0
ADMIN_EMAIL="${GOTION_ADMIN_EMAIL:-admin@gotion.local}"
TIMEOUT="600"

usage() {
  cat <<'EOF'
Usage: deploy/kubernetes/install.sh [options]

Installs Gotion onto a single-node kind cluster with Traefik, generates the
database, token and TLS Secrets, applies the manifests and creates the initial
administrator account.

Options:
  --tag <tag>           Image tag for all seven Gotion images (default: tag in kustomization.yaml, or 'local' with --build)
  --local               Load pre-built local Docker images into kind instead of pulling from GHCR
  --build               Build the seven Gotion images locally from this repository and load them into kind
  --cluster <name>      kind cluster name (default: gotion)
  --host <hostname>     Hostname served by the Ingress and TLS certificate (default: localhost)
  --port <port>         Host HTTPS port mapped to the Ingress (default: 443)
  --admin-email <email> Initial administrator email address (default: admin@gotion.local)
  --timeout <seconds>   Maximum seconds to wait for Gotion to become reachable (default: 600)
  -h, --help            Show this help

Environment variables:
  GOTION_ADMIN_EMAIL    Same as --admin-email
  GOTION_ADMIN_PASSWORD Initial administrator password (8 to 128 characters; random if unset)
  GOTION_BIN_DIR        Directory for downloaded kind/kubectl binaries (default: ${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin)
EOF
}

die() {
  echo "error: $*" >&2
  exit 1
}

need_arg() {
  [[ $# -ge 2 && -n $2 ]] || die "missing value for $1"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      need_arg "$@"
      TAG=$2
      shift 2
      ;;
    --tag=*)
      TAG=${1#*=}
      [[ -n $TAG ]] || die "missing value for --tag"
      shift
      ;;
    --local)
      LOCAL_IMAGES=1
      shift
      ;;
    --build)
      BUILD_IMAGES=1
      LOCAL_IMAGES=1
      shift
      ;;
    --cluster)
      need_arg "$@"
      CLUSTER=$2
      shift 2
      ;;
    --cluster=*)
      CLUSTER=${1#*=}
      [[ -n $CLUSTER ]] || die "missing value for --cluster"
      shift
      ;;
    --host)
      need_arg "$@"
      HOST=$2
      shift 2
      ;;
    --host=*)
      HOST=${1#*=}
      [[ -n $HOST ]] || die "missing value for --host"
      shift
      ;;
    --port)
      need_arg "$@"
      PORT=$2
      shift 2
      ;;
    --port=*)
      PORT=${1#*=}
      [[ -n $PORT ]] || die "missing value for --port"
      shift
      ;;
    --admin-email)
      need_arg "$@"
      ADMIN_EMAIL=$2
      shift 2
      ;;
    --admin-email=*)
      ADMIN_EMAIL=${1#*=}
      [[ -n $ADMIN_EMAIL ]] || die "missing value for --admin-email"
      shift
      ;;
    --timeout)
      need_arg "$@"
      TIMEOUT=$2
      shift 2
      ;;
    --timeout=*)
      TIMEOUT=${1#*=}
      [[ -n $TIMEOUT ]] || die "missing value for --timeout"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (use --help for usage)"
      ;;
  esac
done

# Validate inputs before touching Docker or Kubernetes
[[ $CLUSTER =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "invalid cluster name: $CLUSTER"
[[ ${#HOST} -le 253 && $HOST =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]] || die "invalid hostname: $HOST"
if ! [[ $PORT =~ ^[0-9]+$ ]] || (( 10#$PORT < 1 || 10#$PORT > 65535 )); then
  die "invalid port: $PORT"
fi
PORT=$((10#$PORT))
if ! [[ $TIMEOUT =~ ^[0-9]+$ ]] || (( 10#$TIMEOUT < 1 )); then
  die "invalid timeout: $TIMEOUT"
fi
TIMEOUT=$((10#$TIMEOUT))
[[ ${#ADMIN_EMAIL} -le 254 && $ADMIN_EMAIL =~ ^[^[:space:][:cntrl:]]+@[^[:space:][:cntrl:]]+$ ]] || die "invalid admin email: $ADMIN_EMAIL"
if [[ -n ${GOTION_ADMIN_PASSWORD+set} ]]; then
  pw_len=${#GOTION_ADMIN_PASSWORD}
  (( pw_len >= 8 && pw_len <= 128 )) || die "GOTION_ADMIN_PASSWORD must be 8 to 128 characters"
  [[ ! $GOTION_ADMIN_PASSWORD =~ [[:cntrl:]] ]] || die "GOTION_ADMIN_PASSWORD must not contain control characters"
fi

# Read the list of Gotion images and the single pinned tag from kustomization.yaml
mapfile -t IMAGES < <(sed -n 's/^ *- name: \(ghcr\.io\/bending-forks\/gotion\/[^[:space:]]*\)$/\1/p' "$K8S_DIR/kustomization.yaml")
(( ${#IMAGES[@]} > 0 )) || die "no Gotion images found in $K8S_DIR/kustomization.yaml"

if [[ -z $TAG ]]; then
  if (( BUILD_IMAGES )); then
    TAG="local"
  else
    mapfile -t kustomize_tags < <(sed -n 's/^ *newTag: //p' "$K8S_DIR/kustomization.yaml" | sort -u)
    (( ${#kustomize_tags[@]} == 1 )) || die "expected a single newTag in $K8S_DIR/kustomization.yaml"
    TAG=${kustomize_tags[0]}
  fi
fi
[[ $TAG =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || die "invalid image tag: $TAG"

# Prerequisites: container runtime plus curl and openssl
command -v docker >/dev/null 2>&1 || die "docker is required"
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"
command -v curl >/dev/null 2>&1 || die "curl is required"
command -v openssl >/dev/null 2>&1 || die "openssl is required"

START_SECONDS=$SECONDS
DEADLINE=$((START_SECONDS + TIMEOUT))

TMP_DIR=$(mktemp -d)
chmod 0700 "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

remaining_seconds() {
  local rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  printf '%d\n' "$rem"
}

detect_platform() {
  local os arch
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) os="darwin" ;;
    *) die "unsupported OS for automatic download: $(uname -s)" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch="amd64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) die "unsupported architecture for automatic download: $(uname -m)" ;;
  esac
  printf '%s %s\n' "$os" "$arch"
}

verify_sha256() {
  local file=$1 expected=$2 actual
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$file" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$file" | awk '{print $1}')
  else
    die "sha256sum or shasum is required to verify downloaded binaries"
  fi
  [[ $actual == "$expected" ]] || die "checksum mismatch for $file: expected $expected, got $actual"
}

download_binary() {
  local name=$1 url=$2 expected_sha=$3
  mkdir -p "$BIN_DIR"
  echo "Downloading $name..."
  curl -fsSL "$url" -o "$TMP_DIR/$name.dl"
  verify_sha256 "$TMP_DIR/$name.dl" "$expected_sha"
  chmod 0755 "$TMP_DIR/$name.dl"
  mv "$TMP_DIR/$name.dl" "$BIN_DIR/$name"
}

ensure_kind() {
  command -v kind >/dev/null 2>&1 && return 0
  local os arch sha
  read -r os arch < <(detect_platform)
  case "${os}-${arch}" in
    linux-amd64)  sha="aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d" ;;
    linux-arm64)  sha="20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2" ;;
    darwin-amd64) sha="5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0" ;;
    darwin-arm64) sha="0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f" ;;
    *) die "no pinned kind checksum for ${os}-${arch}" ;;
  esac
  download_binary kind "https://github.com/kubernetes-sigs/kind/releases/download/${KIND_VERSION}/kind-${os}-${arch}" "$sha"
}

ensure_kubectl() {
  command -v kubectl >/dev/null 2>&1 && return 0
  local os arch sha
  read -r os arch < <(detect_platform)
  case "${os}-${arch}" in
    linux-amd64)  sha="dbb78632a3ce9f64c5dbe98bf4200d3063ef67f806745cdf95caf0e1497f4ca8" ;;
    linux-arm64)  sha="266da77a984d697e61062c7e37ddfee81b95804913ea7e564a9188a04784d871" ;;
    darwin-amd64) sha="c05ca5243893c412800aae8f5fbec76408775bc4df5bff20c0d174cc8a51f410" ;;
    darwin-arm64) sha="8d1fa50cc2f7d4bce004a0fd91c3e4d25cb4f8af4ba72c0ca2f6087c594b4e70" ;;
    *) die "no pinned kubectl checksum for ${os}-${arch}" ;;
  esac
  download_binary kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/${os}/${arch}/kubectl" "$sha"
}

# System PATH takes precedence; cached downloads are found on repeat runs
export PATH="$PATH:$BIN_DIR"
ensure_kind
ensure_kubectl

# Build local images if requested, then verify local images exist before creating/modifying the cluster
if (( BUILD_IMAGES )); then
  for img in "${IMAGES[@]}"; do
    name=${img##*/}
    ref="${img}:${TAG}"
    echo "Building $ref..."
    if [[ -f "$REPO_ROOT/services/$name/Dockerfile" ]]; then
      docker build -f "$REPO_ROOT/services/$name/Dockerfile" -t "$ref" "$REPO_ROOT"
    elif [[ -f "$REPO_ROOT/client/$name/Dockerfile" ]]; then
      docker build -f "$REPO_ROOT/client/$name/Dockerfile" -t "$ref" "$REPO_ROOT"
    elif [[ -f "$REPO_ROOT/services/$name/go.mod" ]]; then
      docker build -f "$REPO_ROOT/services/go.Dockerfile" --build-arg "SERVICE=$name" -t "$ref" "$REPO_ROOT"
    else
      die "cannot find Dockerfile for $img"
    fi
  done
fi

IMAGE_REFS=()
for img in "${IMAGES[@]}"; do
  IMAGE_REFS+=("${img}:${TAG}")
done

if (( LOCAL_IMAGES )); then
  for ref in "${IMAGE_REFS[@]}"; do
    docker image inspect "$ref" >/dev/null 2>&1 || die "local image not found: $ref"
  done
fi

CONTEXT="kind-${CLUSTER}"
kctl() {
  kubectl --context "$CONTEXT" "$@"
}

if [[ $PORT == 443 ]]; then
  ORIGIN="https://${HOST}"
else
  ORIGIN="https://${HOST}:${PORT}"
fi

if [[ $HOST == "localhost" ]]; then
  LISTEN_ADDRESS="127.0.0.1"
else
  LISTEN_ADDRESS="0.0.0.0"
fi

# Create the single-node kind cluster, or keep it if it already exists
existing_clusters=$(kind get clusters 2>/dev/null || true)
if grep -Fxq "$CLUSTER" <<<"$existing_clusters"; then
  echo "kind cluster '$CLUSTER' already exists, keeping it"
  kind export kubeconfig --name "$CLUSTER" >/dev/null
else
  cat > "$TMP_DIR/kind-config.yaml" <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraPortMappings:
      - containerPort: ${TRAEFIK_NODE_PORT}
        hostPort: ${PORT}
        listenAddress: "${LISTEN_ADDRESS}"
        protocol: TCP
EOF
  kind create cluster --name "$CLUSTER" --config "$TMP_DIR/kind-config.yaml"
fi

# Load local images into the cluster before applying manifests
if (( LOCAL_IMAGES )); then
  echo "Loading local images into kind cluster '$CLUSTER'..."
  kind load docker-image --name "$CLUSTER" "${IMAGE_REFS[@]}"
fi

# Install Traefik as the cluster's default Ingress controller
kctl apply -k "$K8S_DIR/traefik"
kctl rollout status deployment/traefik --namespace traefik --timeout="$(remaining_seconds)s"

# Generate database, token (Ed25519) and Ingress TLS Secrets (existing Secrets are kept)
KUBECTL_CONTEXT="$CONTEXT" TLS_HOST="$HOST" "$K8S_DIR/secrets.sh"

# Build a temporary Kustomize overlay so the checked-in manifests stay untouched
mkdir -p "$TMP_DIR/overlay"
cp -R "$K8S_DIR" "$TMP_DIR/overlay/base"
{
  cat <<'EOF'
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: gotion
resources:
  - base
EOF

  if [[ $ORIGIN != "https://localhost" ]]; then
    cat <<EOF
configMapGenerator:
  - name: gateway
    behavior: merge
    literals:
      - PUBLIC_ORIGIN=${ORIGIN}
EOF
  fi

  echo "images:"
  for img in "${IMAGES[@]}"; do
    printf '  - name: %s\n    newTag: "%s"\n' "$img" "$TAG"
  done

  if [[ $HOST != "localhost" || $LOCAL_IMAGES -eq 1 ]]; then
    echo "patches:"
    if [[ $HOST != "localhost" ]]; then
      cat <<EOF
  - target:
      kind: Ingress
      name: gotion
    patch: |-
      - op: replace
        path: /spec/tls/0/hosts/0
        value: "${HOST}"
      - op: replace
        path: /spec/rules/0/host
        value: "${HOST}"
EOF
    fi
    if (( LOCAL_IMAGES )); then
      deployment_names=()
      statefulset_names=()
      for img in "${IMAGES[@]}"; do
        name=${img##*/}
        if [[ -f "$K8S_DIR/$name.yaml" ]] && grep -Eq '^kind:[[:space:]]*StatefulSet$' "$K8S_DIR/$name.yaml"; then
          statefulset_names+=("$name")
        else
          deployment_names+=("$name")
        fi
      done
      if (( ${#deployment_names[@]} > 0 )); then
        deployment_pattern=$(IFS='|'; echo "${deployment_names[*]}")
        cat <<EOF
  - target:
      kind: Deployment
      name: ^(${deployment_pattern})$
    patch: |-
      - op: add
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Never
EOF
      fi
      if (( ${#statefulset_names[@]} > 0 )); then
        statefulset_pattern=$(IFS='|'; echo "${statefulset_names[*]}")
        cat <<EOF
  - target:
      kind: StatefulSet
      name: ^(${statefulset_pattern})$
    patch: |-
      - op: add
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Never
EOF
      fi
    fi
  fi
} > "$TMP_DIR/overlay/kustomization.yaml"

# Delete kafka-topics first because Kubernetes rejects changes to an existing Job template
kctl delete job kafka-topics --namespace gotion --ignore-not-found
kctl apply -k "$TMP_DIR/overlay"

# Wait for Kafka topics and every StatefulSet and Deployment to finish rolling out
kctl wait --namespace gotion --for=condition=Complete job/kafka-topics --timeout="$(remaining_seconds)s"

while IFS= read -r resource; do
  [[ -n $resource ]] || continue
  kctl rollout status "$resource" --namespace gotion --timeout="$(remaining_seconds)s"
done < <(kctl get statefulset --namespace gotion -o name)

while IFS= read -r resource; do
  [[ -n $resource ]] || continue
  kctl rollout status "$resource" --namespace gotion --timeout="$(remaining_seconds)s"
done < <(kctl get deployment --namespace gotion -o name)

# Extract the Ingress certificate and wait until Gotion answers over HTTPS through Traefik
kctl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > "$TMP_DIR/gotion.crt"

curl_gotion() {
  curl --silent --show-error --cacert "$TMP_DIR/gotion.crt" \
    --resolve "${HOST}:${PORT}:127.0.0.1" \
    --connect-timeout 5 --max-time 15 "$@"
}

echo "Waiting for Gotion to answer at ${ORIGIN}..."
while true; do
  web_ok=0
  if curl_gotion --fail -o "$TMP_DIR/index.html" "${ORIGIN}/" 2>/dev/null && grep -q '<div id="root">' "$TMP_DIR/index.html"; then
    web_ok=1
  fi
  api_code=$(curl_gotion -o /dev/null -w '%{http_code}' "${ORIGIN}/v1/directory" 2>/dev/null || true)
  if (( web_ok )) && [[ $api_code == "401" ]]; then
    break
  fi
  (( SECONDS < DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for ${ORIGIN} to become reachable"
  sleep 2
done

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

# Create the initial administrator account (or keep the existing Secret)
ADMIN_SECRET_EXISTS=1
if kctl get secret initial-admin --namespace gotion >/dev/null 2>&1; then
  ADMIN_EMAIL=$(kctl get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_EMAIL}' | base64 -d)
  echo "secret/initial-admin kept"
else
  if [[ -n ${GOTION_ADMIN_PASSWORD+set} ]]; then
    ADMIN_PASSWORD=$GOTION_ADMIN_PASSWORD
  else
    ADMIN_PASSWORD=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  fi

  (
    umask 077
    printf '{"email":"%s","password":"%s"}' "$(json_escape "$ADMIN_EMAIL")" "$(json_escape "$ADMIN_PASSWORD")" > "$TMP_DIR/admin.json"
  )

  register_code=$(curl_gotion -o "$TMP_DIR/register.out" -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    --data-binary @"$TMP_DIR/admin.json" \
    "${ORIGIN}/v1/users")

  case "$register_code" in
    201)
      (
        umask 077
        printf '%s' "$ADMIN_EMAIL" > "$TMP_DIR/admin-email"
        printf '%s' "$ADMIN_PASSWORD" > "$TMP_DIR/admin-password"
      )
      kctl create secret generic initial-admin --namespace gotion \
        --from-file=ADMIN_EMAIL="$TMP_DIR/admin-email" \
        --from-file=ADMIN_PASSWORD="$TMP_DIR/admin-password"

      # Verify sign-in over HTTPS and wait for the initial administrator's first workspace with role Admin
      sign_in_code=$(curl_gotion -o "$TMP_DIR/signin.out" -w '%{http_code}' \
        -c "$TMP_DIR/cookies.txt" \
        -X POST -H 'Content-Type: application/json' \
        --data-binary @"$TMP_DIR/admin.json" \
        "${ORIGIN}/v1/sessions")
      [[ $sign_in_code == "204" ]] || die "initial administrator sign-in failed (HTTP $sign_in_code): $(cat "$TMP_DIR/signin.out")"

      while true; do
        dir_code=$(curl_gotion -o "$TMP_DIR/directory.out" -w '%{http_code}' \
          -b "$TMP_DIR/cookies.txt" \
          "${ORIGIN}/v1/directory" 2>/dev/null || true)
        if [[ $dir_code == "200" ]] && grep -q '"workspaceId"' "$TMP_DIR/directory.out" && grep -q '"Admin"' "$TMP_DIR/directory.out"; then
          break
        fi
        (( SECONDS < DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for the initial administrator workspace"
        sleep 1
      done
      ;;
    409)
      echo "initial administrator account '$ADMIN_EMAIL' already exists, keeping it"
      ADMIN_SECRET_EXISTS=0
      ;;
    *)
      die "failed to create initial administrator account (HTTP $register_code): $(cat "$TMP_DIR/register.out")"
      ;;
  esac
fi

ELAPSED=$((SECONDS - START_SECONDS))
echo
echo "Gotion is ready in ${ELAPSED}s."
echo "  URL:     ${ORIGIN}"
echo "  Cluster: ${CONTEXT}"
echo "  Tag:     ${TAG}"
echo "  Admin:   ${ADMIN_EMAIL}"
if (( ADMIN_SECRET_EXISTS )); then
  echo "Read the initial administrator password:"
  echo "  kubectl --context ${CONTEXT} get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d; echo"
fi
echo "Save the Ingress TLS certificate:"
echo "  kubectl --context ${CONTEXT} get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt"
