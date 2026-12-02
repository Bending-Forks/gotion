#!/bin/sh
# Creates in the cluster the Secrets of Gotion, so no credential is ever in the repository: <service>-db for each PostgreSQL server, with the user and database named after the service and a random password; token, the Ed25519 key pair of the sign-in token; tls, the certificate of the Ingress, self-signed for localhost. A Secret that already exists is kept: PostgreSQL takes the password only when it creates its data directory, so a new one would lock the services out of their data, and a new key would sign every user out.
set -eu

kept() {
  if kubectl get secret "$1" --namespace gotion > /dev/null 2>&1; then
    echo "secret/$1 kept"
  else
    return 1
  fi
}

# The credentials go to kubectl as files, readable only by us, since the arguments of a process are visible to every user of the host
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

kubectl apply -f "$(dirname "$0")/namespace.yaml"
for service in account membership editing discussion notification; do
  kept "$service-db" && continue
  # Hexadecimal, so the password goes into a connection URL as it is
  od -An -N24 -tx1 /dev/urandom | tr -d ' \n' > "$dir/password"
  kubectl create secret generic "$service-db" --namespace gotion \
    --from-literal=POSTGRES_USER="$service" \
    --from-literal=POSTGRES_DB="$service" \
    --from-file=POSTGRES_PASSWORD="$dir/password"
done

if ! kept token; then
  openssl genpkey -algorithm ed25519 -out "$dir/private"
  openssl pkey -in "$dir/private" -pubout -out "$dir/public"
  kubectl create secret generic token --namespace gotion \
    --from-file=TOKEN_PRIVATE_KEY="$dir/private" \
    --from-file=TOKEN_PUBLIC_KEY="$dir/public"
fi

if ! kept tls; then
  # P-256, which every browser takes, unlike an Ed25519 certificate; a server certificate and no authority, so trusting it trusts nothing else
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 \
    -subj /CN=localhost -addext subjectAltName=DNS:localhost \
    -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth \
    -keyout "$dir/key" -out "$dir/crt"
  kubectl create secret tls tls --namespace gotion --cert "$dir/crt" --key "$dir/key"
fi
