#!/bin/sh
# Backs up the data of the Gotion installation in namespace gotion, or puts a backup back (deploy/README.md). `backup.sh create <dir>` writes into the new folder <dir> a dump of each of the five databases, the Secret initial-admin, with which install.sh signs the administrator in, and the tag of the images; `backup.sh restore <dir>` puts the databases and initial-admin back, on the same installation or on a clean one. Both stop Gotion while they work: first the gateway, so that no request comes in, then, once every consumer group has read every event on Kafka, the services and the client, since Kafka is not in the backup and a new one holds none of the events in flight. Set KUBECTL_CONTEXT to target a specific kubectl context.
set -eu
umask 077

DATABASES="account membership editing discussion notification"
WAIT=300

kctl() {
  if [ -n "${KUBECTL_CONTEXT:-}" ]; then
    kubectl --context "$KUBECTL_CONTEXT" --namespace gotion "$@"
  else
    kubectl --namespace gotion "$@"
  fi
}

die() {
  echo "backup.sh: $*" >&2
  exit 1
}

if [ $# -ne 2 ] || { [ "$1" != create ] && [ "$1" != restore ]; }; then
  echo "usage: $0 create|restore <dir>" >&2
  exit 2
fi
command=$1
dir=$2
if [ "$command" = create ]; then
  mkdir "$dir"
else
  # Before any database is dropped: a dump whose table of contents cannot be read would leave its database empty
  for db in $DATABASES; do
    kctl exec -i "$db-db-0" -- pg_restore --list < "$dir/$db.dump" > /dev/null || die "$dir/$db.dump is not a dump of pg_dump"
  done
fi

# The client, the gateway, the services and Editing, each with its replicas, so that start puts it back as it was
workloads="$(kctl get deployments -o jsonpath='{range .items[*]}deployment/{.metadata.name}={.spec.replicas} {end}') statefulset/editing=$(kctl get statefulset editing -o jsonpath='{.spec.replicas}')"
for workload in $workloads; do
  # Left by a run that was killed while Gotion was stopped: deploy/README.md says how to start it
  [ "${workload#*=}" != 0 ] || die "${workload%=*} has no replicas: start Gotion first"
done
names=$(for workload in $workloads; do
  name=${workload%=*}
  printf '%s,' "${name#*/}"
done)
names=${names%,}

# Waits until no pod of the workloads in $1, a list of names separated by commas, is left
gone() {
  waited=0
  while [ -n "$(kctl get pods --selector "app.kubernetes.io/name in ($1)" -o name)" ]; do
    [ "$waited" -lt "$WAIT" ] || die "the pods of $1 still run after $WAIT s"
    sleep 2
    waited=$((waited + 2))
  done
}

# The events on Kafka that a consumer group has not read yet: the sum of LAG, with the whole partition when the group has committed no offset there; unknown when kafka-0 does not answer
lag() {
  groups=$(kctl exec kafka-0 -- env KAFKA_HEAP_OPTS=-Xmx64m /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --describe --all-groups 2> /dev/null) || {
    echo unknown
    return
  }
  printf '%s\n' "$groups" | awk '
    $1 == "GROUP" { for (i = 1; i <= NF; i++) column[$i] = i; next }
    column["PARTITION"] && $column["PARTITION"] ~ /^[0-9]+$/ { sum += ($column["LAG"] == "-" ? $column["LOG-END-OFFSET"] : $column["LAG"]) }
    END { print sum + 0 }'
}

stop() {
  echo "Stopping Gotion"
  kctl scale deployment gateway --replicas=0 > /dev/null
  gone gateway
  waited=0
  until [ "$(lag)" = 0 ]; do
    [ "$waited" -lt "$WAIT" ] || die "the consumers still have $(lag) events to read after $WAIT s"
    sleep 2
    waited=$((waited + 2))
  done
  for workload in $workloads; do
    kctl scale "${workload%=*}" --replicas=0 > /dev/null
  done
  gone "$names"
  # A service may have published an event between the last check and its stop
  left=$(lag)
  [ "$left" = 0 ] || die "$left events to read reached Kafka while the services stopped: run the command again"
}

start() {
  echo "Starting Gotion"
  for workload in $workloads; do
    kctl scale "${workload%=*}" --replicas="${workload#*=}" > /dev/null
  done
  for workload in $workloads; do
    kctl rollout status "${workload%=*}" --timeout="${WAIT}s" > /dev/null
  done
}

image=$(kctl get deployment gateway -o jsonpath='{.spec.template.spec.containers[0].image}')
# Set while the databases hold part of the backup: Gotion then stays stopped, since it would run on data of two different moments
partial=0
trap 'status=$?; if [ "$partial" = 1 ]; then echo "backup.sh: the restore stopped halfway and Gotion stays stopped: run it again" >&2; else start; fi; exit $status' EXIT
trap 'exit 130' INT TERM
stop

if [ "$command" = create ]; then
  for db in $DATABASES; do
    echo "Dumping $db"
    kctl exec "$db-db-0" -- sh -c 'pg_dump --format=custom --username="$POSTGRES_USER" "$POSTGRES_DB"' > "$dir/$db.dump"
  done
  # Missing when the manifests were applied without install.sh
  if kctl get secret initial-admin > /dev/null 2>&1; then
    mkdir "$dir/initial-admin"
    for key in ADMIN_EMAIL ADMIN_PASSWORD; do
      kctl get secret initial-admin -o "go-template={{.data.$key | base64decode}}" > "$dir/initial-admin/$key"
    done
  fi
  echo "${image##*:}" > "$dir/tag"
  echo "Backup of ${image##*:} in $dir"
else
  # Migrations only go forward: the services of a later commit bring the data of the backup up to their schema, those of an earlier one cannot read it
  backup=$(cat "$dir/tag" 2> /dev/null || true)
  [ "$backup" = "${image##*:}" ] || echo "backup.sh: the backup comes from ${backup:-an unknown tag} and the installation runs ${image##*:}, which must be the same commit or a later one" >&2
  partial=1
  for db in $DATABASES; do
    echo "Restoring $db"
    kctl exec "$db-db-0" -- sh -c 'dropdb --force --username="$POSTGRES_USER" "$POSTGRES_DB" && createdb --username="$POSTGRES_USER" "$POSTGRES_DB"'
    kctl exec -i "$db-db-0" -- sh -c 'pg_restore --exit-on-error --single-transaction --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"' < "$dir/$db.dump"
  done
  if [ -d "$dir/initial-admin" ]; then
    kctl delete secret initial-admin --ignore-not-found > /dev/null
    kctl create secret generic initial-admin --from-file="$dir/initial-admin" > /dev/null
  fi
  partial=0
  echo "Restored $dir"
fi
