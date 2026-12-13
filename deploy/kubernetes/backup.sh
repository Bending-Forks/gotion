#!/bin/sh
# Backs up the data of the Gotion installation in namespace gotion, or puts a backup back (deploy/README.md). `backup.sh create <dir>` writes into the new folder <dir> a dump of each of the five databases, the Secret initial-admin, with which install.sh signs the administrator in, and the tag of the images; `backup.sh restore <dir>` puts the databases and initial-admin back, on the same installation or on a clean one. Both stop Gotion while they work: first the gateway, so that no request comes in, then, once every consumer group has read every event on Kafka, the services and the client, since Kafka is not in the backup and a new one holds none of the events in flight. Set KUBECTL_CONTEXT to target a specific kubectl context.
set -eu
umask 077

DATABASES="account membership editing discussion notification"
WAIT=300
# Keeps on each workload the replicas to start it with while a run holds it stopped, so that the next run starts it again even if this one is killed
SAVED=gotion.dev/backup-replicas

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

kafka() {
  tool=$1
  shift
  kctl exec kafka-0 -- env KAFKA_HEAP_OPTS=-Xmx64m "/opt/kafka/bin/$tool" --bootstrap-server kafka:9092 "$@"
}

if [ $# -ne 2 ] || { [ "$1" != create ] && [ "$1" != restore ]; }; then
  echo "usage: $0 create|restore <dir>" >&2
  exit 2
fi
command=$1
dir=$2
# One run at a time, since each one stops and starts the same workloads
kctl create configmap backup-lock > /dev/null ||
  die "configmap backup-lock exists or cannot be created: if no other backup.sh is working on this installation, delete it and run again"
# stopped once stop has begun; partial while the databases hold part of the backup, when Gotion stays stopped since it would run on data of two different moments
stopped=0
partial=0
finish() {
  status=$?
  if [ "$partial" = 1 ]; then
    echo "backup.sh: the restore stopped halfway and Gotion stays stopped: run it again" >&2
  elif [ "$stopped" = 1 ]; then
    start || status=1
  fi
  kctl delete configmap backup-lock --ignore-not-found > /dev/null || true
  exit "$status"
}
trap finish EXIT
trap 'exit 130' INT TERM

if [ "$command" = create ]; then
  mkdir "$dir"
else
  # Each dump is read whole before any database is dropped: a damaged one would leave its database empty
  for db in $DATABASES; do
    kctl exec -i "$db-db-0" -- pg_restore --file=/dev/null < "$dir/$db.dump" || die "$dir/$db.dump is not a whole dump of pg_dump"
  done
fi

# The client, the gateway, the services and Editing, each with its replicas, or with those a killed run saved on it
deployments=$(kctl get deployments -o name) || die "cannot list the deployments"
workloads=
names=
for workload in $deployments statefulset/editing; do
  replicas=$(kctl get "$workload" -o jsonpath='{.spec.replicas}/{.metadata.annotations.gotion\.dev/backup-replicas}') || die "cannot read $workload"
  count=${replicas%%/*}
  [ "$count" != 0 ] || count=${replicas#*/}
  [ -n "$count" ] || die "$workload has no replicas: scale it up first"
  kctl annotate --overwrite "$workload" "$SAVED=$count" > /dev/null
  workloads="$workloads $workload=$count"
  names="$names${names:+,}${workload#*/}"
done

# Waits until no pod of the workloads in $1, a list of names separated by commas, is left
gone() {
  waited=0
  while :; do
    pods=$(kctl get pods --selector "app.kubernetes.io/name in ($1)" -o name) || die "cannot list the pods of $1"
    [ -n "$pods" ] || return 0
    [ "$waited" -lt "$WAIT" ] || die "the pods of $1 still run after $WAIT s"
    sleep 2
    waited=$((waited + 2))
  done
}

# The end offset of every partition of every topic, sorted
offsets() {
  ends=$(kafka kafka-get-offsets.sh --exclude-internal-topics) || die "cannot read the offsets of the topics from kafka-0"
  printf '%s\n' "$ends" | sort
}

# The events on Kafka that a running consumer group has not read yet: the sum of LAG, with the whole partition when the group has committed no offset there; unknown when the tool fails
lag() {
  groups=$(kafka kafka-consumer-groups.sh --describe --all-groups 2>&1) || {
    echo unknown
    return
  }
  printf '%s\n' "$groups" | awk '
    /^Error/ { error = 1 }
    $1 == "GROUP" { header = 1; for (i = 1; i <= NF; i++) column[$i] = i; next }
    header && $column["PARTITION"] ~ /^[0-9]+$/ { sum += ($column["LAG"] == "-" ? $column["LOG-END-OFFSET"] : $column["LAG"]) }
    END { print (error || !header) ? "unknown" : sum + 0 }'
}

stop() {
  echo "Stopping Gotion"
  stopped=1
  kctl scale deployment gateway --replicas=0 > /dev/null
  gone gateway
  waited=0
  while :; do
    # Read before the lag: once no group lags, every event up to these offsets has been read
    before=$(offsets)
    [ "$(lag)" != 0 ] || break
    [ "$waited" -lt "$WAIT" ] || die "the consumers still have events to read after $WAIT s"
    sleep 2
    waited=$((waited + 2))
  done
  for workload in $workloads; do
    kctl scale "${workload%=*}" --replicas=0 > /dev/null
  done
  gone "$names"
  # A stopped group no longer lists the partitions it never committed on, so any event published meanwhile counts
  after=$(offsets)
  [ "$after" = "$before" ] || die "an event reached Kafka while the services stopped: run the command again"
}

start() {
  echo "Starting Gotion"
  for workload in $workloads; do
    kctl scale "${workload%=*}" --replicas="${workload#*=}" > /dev/null
  done
  for workload in $workloads; do
    kctl rollout status "${workload%=*}" --timeout="${WAIT}s" > /dev/null
    kctl annotate "${workload%=*}" "$SAVED-" > /dev/null
  done
}

image=$(kctl get deployment gateway -o jsonpath='{.spec.template.spec.containers[0].image}')
stop

if [ "$command" = create ]; then
  for db in $DATABASES; do
    echo "Dumping $db"
    kctl exec "$db-db-0" -- sh -c 'pg_dump --format=custom --username="$POSTGRES_USER" "$POSTGRES_DB"' > "$dir/$db.dump"
  done
  admin=$(kctl get secret initial-admin --ignore-not-found -o name) || die "cannot read secret/initial-admin"
  # None when the manifests were applied without install.sh
  if [ -n "$admin" ]; then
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
