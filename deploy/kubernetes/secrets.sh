#!/bin/sh
# Creates in the cluster the Secrets of Gotion, so no credential is ever in the repository: <service>-db for each PostgreSQL server, with the user and database named after the service and a random password; token, the Ed25519 key pair of the sign-in token; tls, the certificate of the Ingress, self-signed for TLS_HOST (default localhost); grafana, a random password for the admin of Grafana. A Secret that already exists is kept: PostgreSQL takes the password only when it creates its data directory, so a new one would lock the services out of their data, and a new key would sign every user out. Set KUBECTL_CONTEXT to target a specific kubectl context. Falls back to a pinned OpenSSL container via Docker when host openssl is missing or lacks Ed25519 support.
set -eu

OPENSSL_IMAGE="alpine/openssl:3.5.4"

TLS_HOST=$(printf '%s' "${TLS_HOST:-localhost}" | tr '[:upper:]' '[:lower:]')
# Validate as a lowercase RFC 1123 DNS hostname (reject IP literals, empty or >63-char labels)
case "$TLS_HOST" in
  ''|.*|*.|-*|*-|*..*|*.-*|*-.*|*[!a-z0-9.-]*)
    echo "invalid TLS_HOST: $TLS_HOST" >&2
    exit 1
    ;;
esac
if [ "${#TLS_HOST}" -gt 253 ]; then
  echo "invalid TLS_HOST: $TLS_HOST" >&2
  exit 1
fi
case "$TLS_HOST" in
  *[!0-9.]*) ;;
  *)
    echo "invalid TLS_HOST (IP literals are not allowed): $TLS_HOST" >&2
    exit 1
    ;;
esac
old_ifs=$IFS
IFS=.
for label in $TLS_HOST; do
  if [ -z "$label" ] || [ "${#label}" -gt 63 ]; then
    echo "invalid TLS_HOST: $TLS_HOST" >&2
    exit 1
  fi
done
IFS=$old_ifs

kctl() {
  if [ -n "${KUBECTL_CONTEXT:-}" ]; then
    kubectl --context "$KUBECTL_CONTEXT" "$@"
  else
    kubectl "$@"
  fi
}

kept() {
  if kctl get secret "$1" --namespace gotion > /dev/null 2>&1; then
    echo "secret/$1 kept"
  else
    return 1
  fi
}

# The credentials go to kubectl as files, readable only by us, since the arguments of a process are visible to every user of the host
dir=$(mktemp -d)
chmod 0700 "$dir"
trap 'rm -rf "$dir"' EXIT

use_docker_openssl=""
run_openssl() {
  if [ -z "$use_docker_openssl" ]; then
    if command -v openssl > /dev/null 2>&1 && openssl genpkey -algorithm ed25519 > /dev/null 2>&1; then
      use_docker_openssl=0
    elif command -v docker > /dev/null 2>&1; then
      use_docker_openssl=1
    else
      echo "openssl with Ed25519 support (or docker) is required" >&2
      exit 1
    fi
  fi
  if [ "$use_docker_openssl" -eq 1 ]; then
    docker run --rm -u "$(id -u):$(id -g)" -v "$dir:$dir" -w "$dir" "$OPENSSL_IMAGE" "$@"
  else
    openssl "$@"
  fi
}

kctl apply -f "$(dirname "$0")/namespace.yaml"
for service in account membership editing discussion notification; do
  kept "$service-db" && continue
  # Hexadecimal, so the password goes into a connection URL as it is
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$dir/password"
  kctl create secret generic "$service-db" --namespace gotion \
    --from-literal=POSTGRES_USER="$service" \
    --from-literal=POSTGRES_DB="$service" \
    --from-file=POSTGRES_PASSWORD="$dir/password"
done

if ! kept grafana; then
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$dir/password"
  kctl create secret generic grafana --namespace gotion --from-file=GF_SECURITY_ADMIN_PASSWORD="$dir/password"
fi

if ! kept token; then
  run_openssl genpkey -algorithm ed25519 -out "$dir/private"
  run_openssl pkey -in "$dir/private" -pubout -out "$dir/public"
  kctl create secret generic token --namespace gotion \
    --from-file=TOKEN_PRIVATE_KEY="$dir/private" \
    --from-file=TOKEN_PUBLIC_KEY="$dir/public"
fi

if ! kept tls; then
  # P-256, which every browser takes, unlike an Ed25519 certificate; a server certificate and no authority, so trusting it trusts nothing else.
  # Keep CN short (X.509 caps CN at 64 chars) and put the full DNS hostname (up to 253 chars) in subjectAltName.
  run_openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -subj "/CN=gotion" -addext "subjectAltName=DNS:$TLS_HOST" \
    -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth \
    -keyout "$dir/key" -out "$dir/crt"
  kctl create secret tls tls --namespace gotion --cert "$dir/crt" --key "$dir/key"
fi
