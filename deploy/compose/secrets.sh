#!/bin/sh
# Writes .env next to this script, which compose.yaml reads its credentials from: a random password for each PostgreSQL server, and the Ed25519 key pair of the sign-in token, the private key for Account and the public one for the gateway. git ignores the file, so no credential is ever in the repository. A .env that already exists is kept: PostgreSQL takes the password only when it creates its data directory, so a new one would lock the services out of their data, and a new key would sign every user out.
set -eu

env="$(dirname "$0")/.env"
if [ -e "$env" ]; then
  echo "$env kept"
  exit 0
fi
umask 077
key=$(openssl genpkey -algorithm ed25519)
public=$(printf '%s\n' "$key" | openssl pkey -pubout)
# Written aside and moved, so a failure leaves no half file that a second run would keep
{
  for service in ACCOUNT MEMBERSHIP EDITING DISCUSSION NOTIFICATION; do
    # Hexadecimal, so the password goes into a connection URL as it is
    echo "${service}_DB_PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
  done
  # Compose reads a value in double quotes over several lines, as PEM needs
  printf 'TOKEN_PRIVATE_KEY="%s"\nTOKEN_PUBLIC_KEY="%s"\n' "$key" "$public"
} > "$env.new"
mv "$env.new" "$env"
echo "$env written"
