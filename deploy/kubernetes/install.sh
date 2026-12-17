#!/usr/bin/env bash
# Installs Gotion onto a single-node kind cluster with Traefik, generates the database, token and TLS Secrets,
# applies the Kubernetes manifests, waits until Gotion answers over HTTPS and creates the initial administrator account.
# Requires only Docker; falls back to pinned helper containers for curl and openssl when missing from PATH,
# and downloads pinned kind and kubectl binaries with SHA-256 verification.
set -euo pipefail

START_SECONDS=$SECONDS
KIND_VERSION="v0.33.0"
KUBECTL_VERSION="v1.37.4"
CURL_IMAGE="curlimages/curl:8.17.0"
OPENSSL_IMAGE="alpine/openssl:3.5.4"
TRAEFIK_NODE_PORT="30443"

K8S_DIR=$(cd "$(dirname "$0")" && pwd)
REPO_ROOT=$(cd "$K8S_DIR/../.." && pwd)
BIN_DIR="${GOTION_BIN_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin}"

CLUSTER="gotion"
HOST="localhost"
HOST_EXPLICIT=0
PORT="443"
PORT_EXPLICIT=0
TAG=""
TAG_EXPLICIT=0
LOCAL_IMAGES=0
BUILD_IMAGES=0
ADMIN_EMAIL="admin@gotion.local"
ADMIN_EMAIL_EXPLICIT=0
if [[ -n ${GOTION_ADMIN_EMAIL+set} ]]; then
  ADMIN_EMAIL=$GOTION_ADMIN_EMAIL
  ADMIN_EMAIL_EXPLICIT=1
fi
TIMEOUT="600"

usage() {
  cat <<'EOF'
Usage: deploy/kubernetes/install.sh [options]

Installs Gotion onto a single-node kind cluster with Traefik, generates the
database, token and TLS Secrets, applies the manifests and creates the initial
administrator account.

Options:
  --tag <tag>           Image tag for all seven Gotion images (default: checkout commit or
                        nearest published ancestor with unchanged code and manifests,
                        kustomization.yaml without Git, local-<hash> with --build)
  --local               Load pre-built local Docker images into kind instead of pulling from GHCR
  --build               Build the seven Gotion images locally from this repository and load them into kind
  --cluster <name>      kind cluster name (default: gotion)
  --host <hostname>     DNS hostname served by Traefik, the Ingress and TLS certificate (default: localhost)
  --port <port>         Host HTTPS port mapped to Traefik (default: 443)
  --admin-email <email> Initial administrator email address (default: admin@gotion.local)
  --timeout <seconds>   Maximum seconds to wait for Gotion to become reachable (default: 600)
  -h, --help            Show this help

Environment variables:
  GOTION_ADMIN_EMAIL    Same as --admin-email
  GOTION_ADMIN_PASSWORD Initial administrator password (8 to 128 characters; random if unset)
  GOTION_BIN_DIR        Directory for downloaded kind/kubectl binaries (default: ${XDG_CACHE_HOME:-$HOME/.cache}/gotion/bin)
  GHCR_TOKEN            Optional GHCR token for pulling private packages (creates imagePullSecret ghcr)
  GHCR_USERNAME         Username paired with GHCR_TOKEN (default: token)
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
      TAG_EXPLICIT=1
      shift 2
      ;;
    --tag=*)
      TAG=${1#*=}
      [[ -n $TAG ]] || die "missing value for --tag"
      TAG_EXPLICIT=1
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
      HOST_EXPLICIT=1
      shift 2
      ;;
    --host=*)
      HOST=${1#*=}
      [[ -n $HOST ]] || die "missing value for --host"
      HOST_EXPLICIT=1
      shift
      ;;
    --port)
      need_arg "$@"
      PORT=$2
      PORT_EXPLICIT=1
      shift 2
      ;;
    --port=*)
      PORT=${1#*=}
      [[ -n $PORT ]] || die "missing value for --port"
      PORT_EXPLICIT=1
      shift
      ;;
    --admin-email)
      need_arg "$@"
      ADMIN_EMAIL=$2
      ADMIN_EMAIL_EXPLICIT=1
      shift 2
      ;;
    --admin-email=*)
      ADMIN_EMAIL=${1#*=}
      [[ -n $ADMIN_EMAIL ]] || die "missing value for --admin-email"
      ADMIN_EMAIL_EXPLICIT=1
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

validate_hostname() {
  local h=$1 label
  [[ ${#h} -ge 1 && ${#h} -le 253 ]] || return 1
  [[ $h =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$ ]] || return 1
  # Reject IPv4 and numeric literals, which Kubernetes Ingress rules reject
  [[ ! $h =~ ^[0-9.]+$ ]] || return 1
  local IFS=.
  for label in $h; do
    (( ${#label} >= 1 && ${#label} <= 63 )) || return 1
  done
}

# Normalize and validate inputs before touching Docker or Kubernetes
HOST=${HOST,,}
[[ $CLUSTER =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "invalid cluster name: $CLUSTER"
validate_hostname "$HOST" || die "invalid DNS hostname: $HOST"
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

USE_GHCR_AUTH=0
GHCR_USERNAME="${GHCR_USERNAME:-token}"
if (( ! LOCAL_IMAGES )) && [[ -n ${GHCR_TOKEN:-} ]]; then
  [[ ! $GHCR_TOKEN =~ [[:cntrl:]] ]] || die "GHCR_TOKEN must not contain control characters"
  [[ -n $GHCR_USERNAME && ! $GHCR_USERNAME =~ [:[:cntrl:]] ]] || die "invalid GHCR_USERNAME"
  USE_GHCR_AUTH=1
fi

# Read the list of Gotion images from kustomization.yaml
mapfile -t IMAGES < <(sed -n 's/^ *- name: \(ghcr\.io\/bending-forks\/gotion\/[^[:space:]]*\)$/\1/p' "$K8S_DIR/kustomization.yaml")
(( ${#IMAGES[@]} > 0 )) || die "no Gotion images found in $K8S_DIR/kustomization.yaml"

CHECKOUT_TAG=""
if (( ! TAG_EXPLICIT && ! BUILD_IMAGES )); then
  if [[ -e "$REPO_ROOT/.git" ]] && command -v git >/dev/null 2>&1; then
    CHECKOUT_TAG=$(git -C "$REPO_ROOT" rev-parse --verify HEAD) || die "cannot read the checkout commit, use --tag or --build"
    TAG=$CHECKOUT_TAG
  else
    mapfile -t kustomize_tags < <(sed -n 's/^ *newTag: //p' "$K8S_DIR/kustomization.yaml" | sort -u)
    (( ${#kustomize_tags[@]} == 1 )) || die "expected a single newTag in $K8S_DIR/kustomization.yaml"
    TAG=${kustomize_tags[0]}
    echo "No Git checkout available, using the tag from kustomization.yaml: $TAG" >&2
  fi
fi
if (( TAG_EXPLICIT || ! BUILD_IMAGES )); then
  [[ $TAG =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || die "invalid image tag: $TAG"
fi

DEADLINE=$((START_SECONDS + TIMEOUT))

TMP_DIR=$(mktemp -d)
chmod 0700 "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

remaining_seconds() {
  local rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  printf '%d\n' "$rem"
}

check_deadline() {
  (( SECONDS < DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
}

run_bounded() {
  local rem=$1
  shift
  if command -v timeout >/dev/null 2>&1; then
    local rc=0
    timeout -k 2 "$rem" "$@" || rc=$?
    if (( rc == 124 || rc == 137 )); then
      return 124
    fi
    return "$rc"
  fi
  # Portable shell watchdog when timeout is absent from PATH; set -m puts the command in its own process group so children are stopped too
  local cmd_pid watch_pid rc=0 timed_out_file
  timed_out_file=$(mktemp "$TMP_DIR/timeout.XXXXXX")
  rm -f "$timed_out_file"
  set -m
  "$@" </dev/null &
  cmd_pid=$!
  set +m
  (
    trap '[[ -n ${sleep_pid:-} ]] && kill "$sleep_pid" 2>/dev/null || true; exit 0' TERM INT
    sleep "$rem" &
    sleep_pid=$!
    wait "$sleep_pid" 2>/dev/null || true
    if kill -0 "$cmd_pid" 2>/dev/null; then
      : > "$timed_out_file"
      kill -TERM -- -"$cmd_pid" 2>/dev/null || kill -TERM "$cmd_pid" 2>/dev/null || true
      sleep 1 &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || true
      kill -KILL -- -"$cmd_pid" 2>/dev/null || kill -KILL "$cmd_pid" 2>/dev/null || true
    fi
  ) </dev/null >/dev/null 2>&1 &
  watch_pid=$!
  wait "$cmd_pid" || rc=$?
  kill "$watch_pid" 2>/dev/null || true
  wait "$watch_pid" 2>/dev/null || true
  if [[ -f $timed_out_file ]]; then
    rm -f "$timed_out_file"
    return 124
  fi
  return "$rc"
}

run_with_budget() {
  local rem rc=0
  rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  run_bounded "$rem" "$@" || rc=$?
  if (( rc == 124 )); then
    die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  fi
  (( rc == 0 )) || return "$rc"
  check_deadline
}

run_with_budget_quiet() {
  local rem rc=0
  rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  run_bounded "$rem" "$@" >/dev/null 2>&1 || rc=$?
  if (( rc == 124 )); then
    die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  fi
  (( rc == 0 )) || return "$rc"
  check_deadline
}

# Only the container runtime is required on the host
command -v docker >/dev/null 2>&1 || die "docker is required"
run_with_budget_quiet docker info || die "docker daemon is not reachable"

run_curl_timed() {
  local rem
  rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || return 124
  if command -v curl >/dev/null 2>&1; then
    run_bounded "$rem" curl "$@"
  else
    run_bounded "$rem" docker run --rm --network host -u "$(id -u):$(id -g)" -v "$TMP_DIR:$TMP_DIR" "$CURL_IMAGE" "$@"
  fi
}

run_curl() {
  local rc=0
  run_curl_timed "$@" || rc=$?
  (( rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  return "$rc"
}

run_openssl() {
  if command -v openssl >/dev/null 2>&1; then
    run_with_budget openssl "$@"
  else
    run_with_budget docker run --rm -u "$(id -u):$(id -g)" -v "$TMP_DIR:$TMP_DIR" "$OPENSSL_IMAGE" "$@"
  fi
}

sha256_file() {
  local file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    run_with_budget sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    run_with_budget shasum -a 256 "$file" | awk '{print $1}'
  else
    run_openssl dgst -sha256 "$file" | awk '{print $NF}'
  fi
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
  actual=$(sha256_file "$file")
  [[ $actual == "$expected" ]] || die "checksum mismatch for $file: expected $expected, got $actual"
}

download_binary() {
  local name=$1 url=$2 expected_sha=$3 rem
  rem=$(remaining_seconds)
  mkdir -p "$BIN_DIR"
  echo "Downloading $name..."
  run_curl -fsSL --max-time "$rem" "$url" -o "$TMP_DIR/$name.dl"
  verify_sha256 "$TMP_DIR/$name.dl" "$expected_sha"
  chmod 0755 "$TMP_DIR/$name.dl"
  mv "$TMP_DIR/$name.dl" "$BIN_DIR/$name"
  check_deadline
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

CALLER_HAS_KIND=0
CALLER_HAS_KUBECTL=0
command -v kind >/dev/null 2>&1 && CALLER_HAS_KIND=1
command -v kubectl >/dev/null 2>&1 && CALLER_HAS_KUBECTL=1

# System PATH takes precedence; cached downloads are found on repeat runs
export PATH="$PATH:$BIN_DIR"
ensure_kind
ensure_kubectl

if (( CALLER_HAS_KIND )); then
  KIND_DISPLAY="kind"
else
  KIND_DISPLAY="$BIN_DIR/kind"
fi
if (( CALLER_HAS_KUBECTL )); then
  KUBECTL_DISPLAY="kubectl"
else
  KUBECTL_DISPLAY="$BIN_DIR/kubectl"
fi

# Build local images if requested; without --tag, derive one immutable content-addressed tag from the built image IDs
if (( BUILD_IMAGES )); then
  build_tag=$TAG
  if (( ! TAG_EXPLICIT )); then
    build_tag="gotion-build-tmp"
  fi
  built_ids=()
  for img in "${IMAGES[@]}"; do
    name=${img##*/}
    ref="${img}:${build_tag}"
    echo "Building ${img}..."
    if [[ -f "$REPO_ROOT/services/$name/Dockerfile" ]]; then
      run_with_budget docker build -f "$REPO_ROOT/services/$name/Dockerfile" -t "$ref" "$REPO_ROOT"
    elif [[ -f "$REPO_ROOT/client/$name/Dockerfile" ]]; then
      run_with_budget docker build -f "$REPO_ROOT/client/$name/Dockerfile" -t "$ref" "$REPO_ROOT"
    elif [[ -f "$REPO_ROOT/services/$name/go.mod" ]]; then
      run_with_budget docker build -f "$REPO_ROOT/services/go.Dockerfile" --build-arg "SERVICE=$name" -t "$ref" "$REPO_ROOT"
    else
      die "cannot find Dockerfile for $img"
    fi
    if (( ! TAG_EXPLICIT )); then
      img_id=$(run_with_budget docker image inspect --format '{{.Id}}' "$ref")
      [[ -n $img_id ]] || die "failed to read image ID for $ref"
      built_ids+=("${img}=${img_id}")
    fi
  done
  if (( ! TAG_EXPLICIT )); then
    printf '%s\n' "${built_ids[@]}" | LC_ALL=C sort > "$TMP_DIR/built-ids.txt"
    digest=$(sha256_file "$TMP_DIR/built-ids.txt")
    check_deadline
    [[ ${#digest} -ge 12 ]] || die "failed to compute content tag for built images"
    TAG="local-${digest:0:12}"
    for img in "${IMAGES[@]}"; do
      run_with_budget docker tag "${img}:${build_tag}" "${img}:${TAG}"
      run_with_budget_quiet docker rmi "${img}:${build_tag}" || true
      check_deadline
    done
  fi
fi

json_escape() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  printf '%s' "$s"
}

if (( USE_GHCR_AUTH )); then
  auth_b64=$(printf '%s:%s' "$GHCR_USERNAME" "$GHCR_TOKEN" | base64 | tr -d '\n')
  (
    umask 077
    printf '{"auths":{"ghcr.io":{"username":"%s","password":"%s","auth":"%s"}}}' \
      "$(json_escape "$GHCR_USERNAME")" "$(json_escape "$GHCR_TOKEN")" "$auth_b64" > "$TMP_DIR/config.json"
  )
elif (( ! LOCAL_IMAGES )); then
  # Fail fast when pulling from GHCR anonymously if the packages are still private
  first_repo=${IMAGES[0]#ghcr.io/}
  ghcr_rem=$(remaining_seconds)
  ghcr_max=$(( ghcr_rem < 15 ? ghcr_rem : 15 ))
  ghcr_conn=$(( ghcr_max < 5 ? ghcr_max : 5 ))
  ghcr_code=$(run_curl --silent --show-error --connect-timeout "$ghcr_conn" --max-time "$ghcr_max" \
    -o "$TMP_DIR/ghcr-token.json" -w '%{http_code}' \
    "https://ghcr.io/token?service=ghcr.io&scope=repository:${first_repo}:pull" 2>/dev/null || true)
  check_deadline
  if [[ $ghcr_code == "401" || $ghcr_code == "403" ]]; then
    die "GHCR package ${IMAGES[0]} requires authentication (packages are private); set GHCR_TOKEN, make the packages public on GHCR, or use --build / --local"
  fi
fi

if (( LOCAL_IMAGES )); then
  IMAGE_REFS=()
  for img in "${IMAGES[@]}"; do
    ref="${img}:${TAG}"
    run_with_budget_quiet docker image inspect "$ref" || die "local image not found: $ref"
    IMAGE_REFS+=("$ref")
  done
elif [[ -n $CHECKOUT_TAG ]]; then
  # Only main publishes. Never cross a code or manifest change to get past a missing or partial publication.
  TAG=""
  while read -r candidate; do
    git -C "$REPO_ROOT" diff --quiet "$CHECKOUT_TAG" "$candidate" -- . ':!docs' ':!README.md' ':!CONTRIBUTING.md' ':!.claude' || break
    for img in "${IMAGES[@]}"; do
      run_with_budget_quiet docker --config "$TMP_DIR" manifest inspect "$img:$candidate" || continue 2
    done
    TAG=$candidate
    break
  done < <(git -C "$REPO_ROOT" rev-list --first-parent "$CHECKOUT_TAG")
  [[ -n $TAG ]] || die "cannot verify a complete set of GHCR images for $CHECKOUT_TAG, check access, wait for publish or use --build"
  if [[ $TAG != "$CHECKOUT_TAG" ]]; then
    echo "Using published images of $TAG for $CHECKOUT_TAG (only documentation or agent instructions changed)" >&2
  fi
fi

CONTEXT="kind-${CLUSTER}"
PROBE_ADDR="127.0.0.1"
kctl() {
  run_with_budget kubectl --context "$CONTEXT" "$@"
}
kctl_quiet() {
  run_with_budget_quiet kubectl --context "$CONTEXT" "$@"
}

extract_cert_dns_sans() {
  local cert_file=$1 out
  out=$(run_openssl x509 -in "$cert_file" -noout -ext subjectAltName 2>/dev/null || true)
  printf '%s\n' "$out" \
    | tr ',' '\n' \
    | sed -n 's/^[[:space:]]*DNS:\([^[:space:]]*\)[[:space:]]*$/\1/p' \
    | tr '[:upper:]' '[:lower:]'
}

# Create the single-node kind cluster, or validate and preserve an existing cluster BEFORE mutating anything
existing_clusters=$(run_with_budget kind get clusters 2>/dev/null || true)
check_deadline
if grep -Fxq "$CLUSTER" <<<"$existing_clusters"; then
  echo "kind cluster '$CLUSTER' already exists, keeping it"
  run_with_budget kind export kubeconfig --name "$CLUSTER" >/dev/null

  # Require the NodePort 30443 host-port mapping so Traefik is actually reachable, and record its published address
  port_mappings=$(run_with_budget docker port "${CLUSTER}-control-plane" "${TRAEFIK_NODE_PORT}/tcp" 2>/dev/null || true)
  check_deadline
  [[ -n $port_mappings ]] || die "existing kind cluster '$CLUSTER' does not map containerPort ${TRAEFIK_NODE_PORT}/tcp to a host port; recreate it with install.sh or pass a different --cluster"

  existing_port=""
  existing_probe=""
  while IFS= read -r mapping; do
    [[ -n $mapping ]] || continue
    [[ $mapping == *:* ]] || die "unexpected port mapping for cluster '$CLUSTER': $mapping"
    map_addr=${mapping%:*}
    map_port=${mapping##*:}
    [[ $map_port =~ ^[0-9]+$ ]] || die "unexpected port mapping for cluster '$CLUSTER': $mapping"
    if (( PORT_EXPLICIT )) && [[ $map_port != "$PORT" ]]; then
      continue
    fi
    case "$map_addr" in
      127.0.0.1|0.0.0.0)
        candidate_addr="127.0.0.1"
        ;;
      "[::1]"|"[::]")
        candidate_addr="[::1]"
        ;;
      *)
        if [[ $map_addr =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || $map_addr =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
          candidate_addr=$map_addr
        else
          die "unexpected listen address in port mapping for cluster '$CLUSTER': $mapping"
        fi
        ;;
    esac
    if [[ -z $existing_port ]]; then
      existing_port=$map_port
      existing_probe=$candidate_addr
    elif [[ $map_port == "$existing_port" && $candidate_addr == "127.0.0.1" ]]; then
      existing_probe="127.0.0.1"
    fi
  done <<<"$port_mappings"

  if [[ -z $existing_port ]]; then
    first_port=$(head -n 1 <<<"$port_mappings")
    first_port=${first_port##*:}
    die "cluster '$CLUSTER' maps host port ${first_port}; cannot change to $PORT without recreating the cluster"
  fi
  PORT=$existing_port
  PROBE_ADDR=$existing_probe

  # Recover installed host from Ingress or from retained secret/tls (in case a prior run stopped before apply)
  ingress_host=$(kctl get ingress gotion --namespace gotion -o jsonpath='{.spec.rules[0].host}' 2>/dev/null || true)
  check_deadline
  ingress_host=${ingress_host,,}

  HAS_EXISTING_TLS=0
  tls_sans=""
  if kctl_quiet get secret tls --namespace gotion; then
    HAS_EXISTING_TLS=1
    kctl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > "$TMP_DIR/existing-tls.crt"
    tls_sans=$(extract_cert_dns_sans "$TMP_DIR/existing-tls.crt")
  fi

  existing_host=$ingress_host
  if [[ -z $existing_host && -n $tls_sans ]]; then
    existing_host=$(head -n 1 <<<"$tls_sans")
  fi

  if [[ -n $existing_host ]]; then
    if (( HOST_EXPLICIT )) && [[ $HOST != "$existing_host" ]]; then
      die "cluster '$CLUSTER' is configured for host '$existing_host'; cannot change to '$HOST' while keeping the existing TLS Secret"
    fi
    HOST=$existing_host
  fi

  # Verify the retained TLS certificate covers the resolved host before applying anything
  if (( HAS_EXISTING_TLS )); then
    if [[ -z $tls_sans ]] || ! grep -Fxq "$HOST" <<<"$tls_sans"; then
      die "existing secret/tls does not cover host '$HOST' (certificate DNS SANs: $(tr '\n' ',' <<<"$tls_sans" | sed 's/,$//')); delete secret/tls or pass the matching --host"
    fi
  fi

  # Reject conflicting initial-admin overrides BEFORE mutating any cluster resource
  if kctl_quiet get secret initial-admin --namespace gotion; then
    pre_email=$(kctl get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_EMAIL}' | base64 -d)
    pre_password=$(kctl get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d)
    [[ -n $pre_email && -n $pre_password ]] || die "existing secret/initial-admin is incomplete"
    if (( ADMIN_EMAIL_EXPLICIT )) && [[ $ADMIN_EMAIL != "$pre_email" ]]; then
      die "secret/initial-admin already exists for '$pre_email'; cannot change to '$ADMIN_EMAIL'"
    fi
    if [[ -n ${GOTION_ADMIN_PASSWORD+set} ]] && [[ $GOTION_ADMIN_PASSWORD != "$pre_password" ]]; then
      die "secret/initial-admin already exists with a different password"
    fi
  fi
else
  if [[ $HOST == "localhost" ]]; then
    LISTEN_ADDRESS="127.0.0.1"
  else
    LISTEN_ADDRESS="0.0.0.0"
  fi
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
  run_with_budget kind create cluster --name "$CLUSTER" --config "$TMP_DIR/kind-config.yaml"
fi

if [[ $PORT == 443 ]]; then
  ORIGIN="https://${HOST}"
else
  ORIGIN="https://${HOST}:${PORT}"
fi

# Load local images into the cluster before applying manifests
if (( LOCAL_IMAGES )); then
  echo "Loading local images into kind cluster '$CLUSTER'..."
  run_with_budget kind load docker-image --name "$CLUSTER" "${IMAGE_REFS[@]}"
fi

# Generate namespace gotion plus database, token (Ed25519) and Ingress TLS Secrets (existing Secrets are kept)
KUBECTL_CONTEXT="$CONTEXT" TLS_HOST="$HOST" run_with_budget "$K8S_DIR/secrets.sh"

# Create or update the GHCR pull Secret when GHCR_TOKEN is provided
if (( USE_GHCR_AUTH )); then
  (
    umask 077
    kctl create secret generic ghcr --namespace gotion \
      --type=kubernetes.io/dockerconfigjson \
      --from-file=.dockerconfigjson="$TMP_DIR/config.json" \
      --dry-run=client -o yaml > "$TMP_DIR/ghcr-secret.yaml"
  )
  kctl apply -f "$TMP_DIR/ghcr-secret.yaml"
fi

# Copy only the Ingress TLS material into namespace traefik so Traefik runs with zero Kubernetes API RBAC
(
  umask 077
  kctl get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > "$TMP_DIR/gotion.crt"
  kctl get secret tls --namespace gotion -o jsonpath='{.data.tls\.key}' | base64 -d > "$TMP_DIR/gotion.key"
)
kctl apply -f "$K8S_DIR/traefik/namespace.yaml"
(
  umask 077
  kctl create secret tls tls --namespace traefik \
    --cert="$TMP_DIR/gotion.crt" --key="$TMP_DIR/gotion.key" \
    --dry-run=client -o yaml > "$TMP_DIR/traefik-tls-secret.yaml"
)
kctl apply -f "$TMP_DIR/traefik-tls-secret.yaml"

# Record a checksum of the TLS material in the pod template so replacing the certificate triggers a Traefik rollout
(
  umask 077
  cat "$TMP_DIR/gotion.crt" "$TMP_DIR/gotion.key" > "$TMP_DIR/tls-bundle.pem"
)
tls_sha256=$(sha256_file "$TMP_DIR/tls-bundle.pem")
rm -f "$TMP_DIR/tls-bundle.pem"
check_deadline
[[ -n $tls_sha256 ]] || die "failed to compute TLS checksum"

# Prepare Traefik overlay (updating Host rule when HOST != localhost) and roll it out
cp -R "$K8S_DIR/traefik" "$TMP_DIR/traefik-overlay"
if [[ $HOST != "localhost" ]]; then
  sed "s/Host(\`localhost\`)/Host(\`${HOST}\`)/g" "$K8S_DIR/traefik/dynamic.yaml" > "$TMP_DIR/traefik-overlay/dynamic.yaml"
fi
cat >> "$TMP_DIR/traefik-overlay/kustomization.yaml" <<EOF

patches:
  - patch: |-
      apiVersion: apps/v1
      kind: Deployment
      metadata:
        name: traefik
      spec:
        template:
          metadata:
            annotations:
              gotion.dev/tls-sha256: "${tls_sha256}"
EOF
kctl apply -k "$TMP_DIR/traefik-overlay"
kctl rollout status deployment/traefik --namespace traefik --timeout="$(remaining_seconds)s"

# Build a temporary Kustomize overlay for Gotion so the checked-in manifests stay untouched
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

  if [[ $HOST != "localhost" || $LOCAL_IMAGES -eq 1 || $USE_GHCR_AUTH -eq 1 ]]; then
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
    if (( LOCAL_IMAGES || USE_GHCR_AUTH )); then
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
EOF
        if (( LOCAL_IMAGES )); then
          cat <<'EOF'
      - op: add
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Never
EOF
        fi
        if (( USE_GHCR_AUTH )); then
          cat <<'EOF'
      - op: add
        path: /spec/template/spec/imagePullSecrets
        value: [{ name: ghcr }]
EOF
        fi
      fi
      if (( ${#statefulset_names[@]} > 0 )); then
        statefulset_pattern=$(IFS='|'; echo "${statefulset_names[*]}")
        cat <<EOF
  - target:
      kind: StatefulSet
      name: ^(${statefulset_pattern})$
    patch: |-
EOF
        if (( LOCAL_IMAGES )); then
          cat <<'EOF'
      - op: add
        path: /spec/template/spec/containers/0/imagePullPolicy
        value: Never
EOF
        fi
        if (( USE_GHCR_AUTH )); then
          cat <<'EOF'
      - op: add
        path: /spec/template/spec/imagePullSecrets
        value: [{ name: ghcr }]
EOF
        fi
      fi
    fi
  fi
} > "$TMP_DIR/overlay/kustomization.yaml"

# Delete kafka-topics first because Kubernetes rejects changes to an existing Job template
kctl delete job kafka-topics --namespace gotion --ignore-not-found
kctl apply -k "$TMP_DIR/overlay"

# Wait for Kafka topics and every StatefulSet and Deployment to finish rolling out
kctl wait --namespace gotion --for=condition=Complete job/kafka-topics --timeout="$(remaining_seconds)s"

statefulsets=$(kctl get statefulset --namespace gotion -o name)
[[ -n $statefulsets ]] || die "no StatefulSets found in namespace gotion"
while IFS= read -r resource; do
  [[ -n $resource ]] || continue
  kctl rollout status "$resource" --namespace gotion --timeout="$(remaining_seconds)s"
done <<<"$statefulsets"

deployments=$(kctl get deployment --namespace gotion -o name)
[[ -n $deployments ]] || die "no Deployments found in namespace gotion"
while IFS= read -r resource; do
  [[ -n $resource ]] || continue
  kctl rollout status "$resource" --namespace gotion --timeout="$(remaining_seconds)s"
done <<<"$deployments"

curl_gotion() {
  local rem req_max conn_max
  rem=$((DEADLINE - SECONDS))
  (( rem > 0 )) || return 124
  req_max=$(( rem < 15 ? rem : 15 ))
  conn_max=$(( req_max < 5 ? req_max : 5 ))
  run_curl_timed --silent --show-error --cacert "$TMP_DIR/gotion.crt" \
    --resolve "${HOST}:${PORT}:${PROBE_ADDR}" \
    --connect-timeout "$conn_max" --max-time "$req_max" "$@"
}

echo "Waiting for Gotion to answer at ${ORIGIN}..."
while true; do
  check_deadline
  web_ok=0
  web_rc=0
  curl_gotion --fail -o "$TMP_DIR/index.html" "${ORIGIN}/" 2>/dev/null || web_rc=$?
  (( web_rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  if (( web_rc == 0 )) && grep -q '<div id="root">' "$TMP_DIR/index.html"; then
    web_ok=1
  fi
  check_deadline
  api_rc=0
  api_code=$(curl_gotion -o /dev/null -w '%{http_code}' "${ORIGIN}/v1/directory" 2>/dev/null) || api_rc=$?
  (( api_rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  check_deadline
  if (( web_ok )) && [[ $api_code == "401" ]]; then
    break
  fi
  (( SECONDS < DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  sleep 2
done

# Returns 0 only if the JSON directory response has a workspace entry with a non-empty workspaceId and role == "Admin"
directory_has_admin() {
  awk '
    function next_tok(   c, s, esc) {
      while (pos <= n && substr(txt, pos, 1) ~ /[ \t\r\n]/) pos++
      if (pos > n) return ""
      c = substr(txt, pos, 1)
      if (c == "\"") {
        pos++
        s = ""
        while (pos <= n) {
          c = substr(txt, pos, 1)
          pos++
          if (c == "\\") {
            if (pos <= n) {
              esc = substr(txt, pos, 1)
              pos++
              s = s "\\" esc
            }
          } else if (c == "\"") {
            tok_val = s
            return "STR"
          } else {
            s = s c
          }
        }
        return ""
      }
      if (c ~ /[{\[\]}:,]/) { pos++; return c }
      s = ""
      while (pos <= n && substr(txt, pos, 1) !~ /[ \t\r\n{\[\]}:,]/) {
        s = s substr(txt, pos, 1)
        pos++
      }
      tok_val = s
      return "LIT"
    }
    { txt = txt $0 "\n" }
    END {
      n = length(txt)
      pos = 1
      depth = 0
      ws_arr_depth = 0
      expect_ws_arr = 0
      entry_depth = 0
      entry_has_id = 0
      entry_is_admin = 0
      pending_key = ""
      found = 0
      while ((t = next_tok()) != "") {
        if (t == "{") {
          depth++
          stack[depth] = "{"
          if (ws_arr_depth > 0 && depth == ws_arr_depth + 1) {
            entry_depth = depth
            entry_has_id = 0
            entry_is_admin = 0
            pending_key = ""
          }
          expect_key[depth] = 1
        } else if (t == "}") {
          if (entry_depth > 0 && depth == entry_depth) {
            if (entry_has_id && entry_is_admin) { found = 1; exit 0 }
            entry_depth = 0
          }
          depth--
        } else if (t == "[") {
          depth++
          stack[depth] = "["
          if (expect_ws_arr && depth == 2) {
            ws_arr_depth = depth
            expect_ws_arr = 0
          }
          expect_key[depth] = 0
        } else if (t == "]") {
          if (ws_arr_depth > 0 && depth == ws_arr_depth) ws_arr_depth = 0
          depth--
        } else if (t == ":") {
          expect_key[depth] = 0
        } else if (t == ",") {
          if (stack[depth] == "{") {
            expect_key[depth] = 1
            if (depth == entry_depth) pending_key = ""
          }
        } else if (t == "STR") {
          if (stack[depth] == "{" && expect_key[depth]) {
            if (depth == 1 && tok_val == "workspaces") expect_ws_arr = 1
            if (depth == entry_depth) pending_key = tok_val
          } else if (depth == entry_depth) {
            if (pending_key == "workspaceId" && tok_val != "") entry_has_id = 1
            if (pending_key == "role" && tok_val == "Admin") entry_is_admin = 1
            pending_key = ""
          }
        } else if (t == "LIT") {
          if (depth == entry_depth) pending_key = ""
          if (depth == 1) expect_ws_arr = 0
        }
      }
      exit (found ? 0 : 1)
    }
  ' "$1"
}

# Save or reuse bootstrap credentials BEFORE registration, then verify sign-in and Admin workspace on every run
CREATED_ADMIN_SECRET=0
if kctl get secret initial-admin --namespace gotion >/dev/null 2>&1; then
  ADMIN_EMAIL=$(kctl get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_EMAIL}' | base64 -d)
  ADMIN_PASSWORD=$(kctl get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d)
  echo "secret/initial-admin kept"
else
  if [[ -n ${GOTION_ADMIN_PASSWORD+set} ]]; then
    ADMIN_PASSWORD=$GOTION_ADMIN_PASSWORD
  else
    ADMIN_PASSWORD=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  fi
  (
    umask 077
    printf '%s' "$ADMIN_EMAIL" > "$TMP_DIR/admin-email"
    printf '%s' "$ADMIN_PASSWORD" > "$TMP_DIR/admin-password"
  )
  kctl create secret generic initial-admin --namespace gotion \
    --from-file=ADMIN_EMAIL="$TMP_DIR/admin-email" \
    --from-file=ADMIN_PASSWORD="$TMP_DIR/admin-password"
  CREATED_ADMIN_SECRET=1
fi

(
  umask 077
  printf '{"email":"%s","password":"%s"}' "$(json_escape "$ADMIN_EMAIL")" "$(json_escape "$ADMIN_PASSWORD")" > "$TMP_DIR/admin.json"
)

cleanup_new_admin_secret() {
  if (( CREATED_ADMIN_SECRET )); then
    kctl delete secret initial-admin --namespace gotion --ignore-not-found >/dev/null 2>&1 || true
  fi
}

sign_in_admin() {
  local code="" rc=0
  code=$(curl_gotion -o "$TMP_DIR/signin.out" -w '%{http_code}' \
    -c "$TMP_DIR/cookies.txt" \
    -X POST -H 'Content-Type: application/json' \
    --data-binary @"$TMP_DIR/admin.json" \
    "${ORIGIN}/v1/sessions" 2>/dev/null) || rc=$?
  (( rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  printf '%s' "$code"
}

register_admin() {
  local code="" rc=0
  code=$(curl_gotion -o "$TMP_DIR/register.out" -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    --data-binary @"$TMP_DIR/admin.json" \
    "${ORIGIN}/v1/users" 2>/dev/null) || rc=$?
  (( rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  printf '%s' "$code"
}

if (( CREATED_ADMIN_SECRET )); then
  register_code=$(register_admin)
  check_deadline
  case "$register_code" in
    201)
      sign_in_code=$(sign_in_admin)
      check_deadline
      [[ $sign_in_code == "204" ]] || die "initial administrator sign-in failed (HTTP $sign_in_code): $(cat "$TMP_DIR/signin.out")"
      ;;
    400)
      cleanup_new_admin_secret
      die "invalid initial administrator credentials (HTTP 400): $(cat "$TMP_DIR/register.out")"
      ;;
    409)
      sign_in_code=$(sign_in_admin)
      check_deadline
      if [[ $sign_in_code == "401" ]]; then
        cleanup_new_admin_secret
        die "administrator account '$ADMIN_EMAIL' already exists with different credentials (sign-in returned HTTP 401)"
      fi
      [[ $sign_in_code == "204" ]] || die "administrator account '$ADMIN_EMAIL' already exists and sign-in returned HTTP $sign_in_code (kept secret/initial-admin for retry)"
      ;;
    *)
      # Ambiguous transport or server error: Account may have committed the user, so keep secret/initial-admin and reconcile via sign-in
      sign_in_code=$(sign_in_admin)
      check_deadline
      if [[ $sign_in_code != "204" ]]; then
        die "registration returned an ambiguous result (HTTP ${register_code:-000}); kept secret/initial-admin so a rerun can reconcile"
      fi
      ;;
  esac
else
  # Existing Secret: try sign-in first; if 401, a previous run may have stopped before registration committed
  sign_in_code=$(sign_in_admin)
  check_deadline
  if [[ $sign_in_code == "401" ]]; then
    register_code=$(register_admin)
    check_deadline
    [[ $register_code == "201" ]] || die "initial administrator credentials in secret/initial-admin do not sign in and registration returned HTTP ${register_code:-000}: $(cat "$TMP_DIR/register.out")"
    sign_in_code=$(sign_in_admin)
    check_deadline
  fi
  [[ $sign_in_code == "204" ]] || die "initial administrator sign-in failed (HTTP ${sign_in_code:-000}): $(cat "$TMP_DIR/signin.out")"
fi

# Always wait until the initial administrator has a workspace entry with role == "Admin" in the directory.
# If the directory stays without an Admin workspace, periodically repeat sign-in so Account's idempotent
# first-workspace policy can recover a failed first-workspace transaction without reading Account's database
# or creating duplicate workspaces while Membership is still catching up.
empty_polls=0
while true; do
  check_deadline
  dir_rc=0
  dir_code=$(curl_gotion -o "$TMP_DIR/directory.out" -w '%{http_code}' \
    -b "$TMP_DIR/cookies.txt" \
    "${ORIGIN}/v1/directory" 2>/dev/null) || dir_rc=$?
  (( dir_rc == 124 )) && die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  check_deadline
  if [[ $dir_code == "200" ]] && directory_has_admin "$TMP_DIR/directory.out"; then
    break
  fi
  if [[ $dir_code == "200" ]]; then
    empty_polls=$((empty_polls + 1))
    if (( empty_polls == 2 || (empty_polls > 2 && (empty_polls - 2) % 5 == 0) )); then
      retry_sign_in=$(sign_in_admin)
      check_deadline
      [[ $retry_sign_in == "204" ]] || die "initial administrator sign-in failed while waiting for workspace (HTTP ${retry_sign_in:-000}): $(cat "$TMP_DIR/signin.out")"
    fi
  fi
  (( SECONDS < DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
  sleep 1
done

(( SECONDS <= DEADLINE )) || die "timed out after ${TIMEOUT}s waiting for Gotion to become reachable"
ELAPSED=$((SECONDS - START_SECONDS))
echo
echo "Gotion is ready in ${ELAPSED}s."
echo "  URL:     ${ORIGIN}"
echo "  Cluster: ${CONTEXT}"
echo "  Tag:     ${TAG}"
echo "  Admin:   ${ADMIN_EMAIL}"
echo "Read the initial administrator password:"
echo "  ${KUBECTL_DISPLAY} --context ${CONTEXT} get secret initial-admin --namespace gotion -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d; echo"
echo "Save the Ingress TLS certificate:"
echo "  ${KUBECTL_DISPLAY} --context ${CONTEXT} get secret tls --namespace gotion -o jsonpath='{.data.tls\.crt}' | base64 -d > gotion.crt"
echo "Remove the cluster:"
echo "  ${KIND_DISPLAY} delete cluster --name ${CLUSTER}"
if (( ! CALLER_HAS_KIND || ! CALLER_HAS_KUBECTL )); then
  echo "Add the downloaded tools to PATH in your shell:"
  # shellcheck disable=SC2016
  printf '  export PATH=%q:"$PATH"\n' "$BIN_DIR"
fi
