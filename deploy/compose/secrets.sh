#!/bin/sh
# Writes .env next to this script, which compose.yaml reads its credentials from: a random password for each PostgreSQL server, and the Ed25519 key pair of the sign-in token, the private key for Account and the public one for the gateway. git ignores the file, so no credential is ever in the repository. A .env that already exists is kept: PostgreSQL takes the password only when it creates its data directory, so a new one would lock the services out of their data, and a new key would sign every user out.
# Every worktree shares the instance gotion-system and its volumes, so they share one .env too: the one of the main checkout, which a worktree links to.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
main=$(git -C "$here" rev-parse --path-format=absolute --git-common-dir 2> /dev/null) && env="${main%/.git}/deploy/compose/.env" || env="$here/.env"
if [ -e "$env" ]; then
  echo "$env kept"
else
  umask 077
  mkdir -p "$(dirname "$env")"
  key=$(openssl genpkey -algorithm ed25519)
  public=$(printf '%s\n' "$key" | openssl pkey -pubout)
  # Written aside, then linked under its name, which fails if another run got there first: no run ever sees half a file
  new=$(mktemp "$env.XXXXXX")
  {
    for service in ACCOUNT MEMBERSHIP EDITING DISCUSSION NOTIFICATION; do
      # Hexadecimal, so the password goes into a connection URL as it is
      echo "${service}_DB_PASSWORD=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"
    done
    # Compose reads a value in double quotes over several lines, as PEM needs
    printf 'TOKEN_PRIVATE_KEY="%s"\nTOKEN_PUBLIC_KEY="%s"\n' "$key" "$public"
  } > "$new"
  if ln "$new" "$env" 2> /dev/null; then
    echo "$env written"
  elif [ -e "$env" ]; then
    echo "$env kept"
  else
    rm "$new"
    echo "cannot write $env" >&2
    exit 1
  fi
  rm "$new"
fi
if [ ! -e "$here/.env" ]; then
  # Another run may have made the same link in the meantime
  ln -s "$env" "$here/.env" 2> /dev/null || [ "$(readlink "$here/.env")" = "$env" ]
  echo "$here/.env linked to it"
fi
