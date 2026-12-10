#!/bin/sh
# Creates in the cluster the Secrets of Gotion, so no credential is ever in the repository: <service>-db for each PostgreSQL server, with the user and database named after the service and a random password; token, the Ed25519 key pair of the sign-in token; tls, the certificate of the Ingress, self-signed for TLS_HOST (default localhost). A Secret that already exists is kept: PostgreSQL takes the password only when it creates its data directory, so a new one would lock the services out of their data, and a new key would sign every user out. Set KUBECTL_CONTEXT to target a specific kubectl context.
set -eu

TLS_HOST=${TLS_HOST:-localhost}
case "$TLS_HOST" in
  ''|.*|*.|-*|*-|*..*|*.-*|*-.*|*[!A-Za-z0-9.-]*)
    echo "invalid TLS_HOST: $TLS_HOST" >&2
    exit 1
    ;;
esac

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
trap 'rm -rf "$dir"' EXIT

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

if ! kept token; then
  openssl genpkey -algorithm ed25519 -out "$dir/private"
  openssl pkey -in "$dir/private" -pubout -out "$dir/public"
  kctl create secret generic token --namespace gotion \
    --from-file=TOKEN_PRIVATE_KEY="$dir/private" \
    --from-file=TOKEN_PUBLIC_KEY="$dir/public"
fi

if ! kept tls; then
  # P-256, which every browser takes, unlike an Ed25519 certificate; a server certificate and no authority, so trusting it trusts nothing else
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -subj "/CN=$TLS_HOST" -addext "subjectAltName=DNS:$TLS_HOST" \
    -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth \
    -keyout "$dir/key" -out "$dir/crt"
  kctl create secret tls tls --namespace gotion --cert "$dir/crt" --key "$dir/key"
fi
