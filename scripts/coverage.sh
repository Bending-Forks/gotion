#!/usr/bin/env bash
# Measures the test coverage of every Go module and npm workspace, with all their tests, into coverage/<module>/: coverage.out, the
# profile of go test, or lcov.info, and junit.xml, the results of the tests. The integration tests run against the servers of compose.yaml,
# which must be up (CONTRIBUTING.md); GOTION_PORT_PREFIX picks a second instance. Every suite runs even when another fails, and the script fails at
# the end if one did, or if its report could not be written. .github/workflows/coverage.yml runs it on main.
set -uo pipefail
cd "$(dirname "$0")/.."
PATH="$PWD/node_modules/.bin:$PATH"
rm -rf coverage
failed=()

export TEST_KAFKA_BROKERS="localhost:${GOTION_PORT_PREFIX-}9094"

# Go: the tests of a module count for every package of that module, so the tests of a service through its main cover its adapters too.
# Left out: the files a generator wrote, with the header Go reserves for them (the generated job of ci.yml reads it too), and the
# packages that only tests use, named after test as Go names its own (httptest), such as contracttest
generated=$(git ls-files -z '*.go' | while IFS= read -r -d '' file; do
  sed '/^package /q' "$file" | grep -q '^// Code generated .* DO NOT EDIT\.$' && echo "/$file:"
done)
list=$(go list -m -f '{{.Dir}}') || exit 1
mapfile -t modules <<< "$list"
for dir in "${modules[@]}"; do
  module=${dir#"$PWD/"}
  out=coverage/${module##*/}
  mkdir -p "$out"
  TEST_DATABASE_URL="postgres://account:account@localhost:${GOTION_PORT_PREFIX-}5433/account" \
    go run gotest.tools/gotestsum@v1.13.0 --junitfile "$out/junit.xml" -- \
    -count=1 -coverpkg="./$module/..." -coverprofile="$out/raw.out" "./$module/..." || failed+=("$module")
  grep -v -F -f <(printf '%s' "$generated") "$out/raw.out" | grep -v -E '/[a-z]*test/[^/]+\.go:' > "$out/coverage.out" && rm "$out/raw.out" ||
    failed+=("$module")
  go tool cover -func="$out/coverage.out" | tail -n 1 | sed "s|^total:|$module|"
done

# The paths of an lcov report are relative to its workspace, those Codecov reads to the repository
lcov() { sed "s|^SF:|SF:$1/|" "coverage/${1##*/}/lcov/lcov.info" > "coverage/${1##*/}/lcov.info" && rm -r "coverage/${1##*/}/lcov"; }

# Editing and the CRDT package run their TypeScript on Node.js; c8 --all counts at 0% the sources no test loads. Left out: the tests, the
# fixtures they share, the types generated from the specifications, and document.ts, which only re-exports types and so never loads
for module in services/editing packages/crdt; do
  out=$PWD/coverage/${module##*/}
  (cd "$module" && TEST_DATABASE_URL="postgres://editing:editing@localhost:${GOTION_PORT_PREFIX-}5435/editing" \
    c8 --all --src src --include 'src/**/*.ts' --extension .ts \
    --exclude 'src/**/*.test.ts' --exclude 'src/**/*-fixture.ts' \
    --exclude 'src/adapters/**/*.v1.ts' --exclude src/adapters/events/envelope.ts --exclude src/adapters/membership-api.ts \
    --exclude src/domain/document.ts \
    --reporter lcovonly --reporter text-summary --report-dir "$out/lcov" \
    node --test --test-reporter=dot --test-reporter-destination=stdout \
    --test-reporter=junit --test-reporter-destination="$out/junit.xml" 'src/**/*.test.ts') || failed+=("$module")
  lcov "$module" || failed+=("$module")
done

# The web client with Vitest, which counts the sources no test imports as well. Left out: the tests, testing.ts that they share, and
# the types generated from the specifications. Its JSON report has the start and the end of the run, which its JUnit report lacks. The
# coverage slows the tests, so a test of the editor can pass the 5 s Vitest gives it on a slow runner: the node job of ci.yml keeps them
(cd client/web && vitest run --testTimeout=30000 --reporter=dot --reporter=junit --outputFile.junit="$PWD/../../coverage/web/junit.xml" \
  --reporter=json --outputFile.json="$PWD/../../coverage/web/vitest.json" \
  --coverage.enabled --coverage.provider=v8 --coverage.include='src/**/*.{ts,tsx}' \
  --coverage.exclude='src/**/*.test.{ts,tsx}' --coverage.exclude=src/testing.ts --coverage.exclude='src/api/generated/**' \
  --coverage.reporter=lcovonly --coverage.reporter=text-summary --coverage.reportsDirectory=../../coverage/web/lcov) || failed+=(client/web)
lcov client/web || failed+=(client/web)

if [ ${#failed[@]} -gt 0 ]; then
  echo "Tests or reports failed in: $(printf '%s\n' "${failed[@]}" | sort -u | paste -sd ' ')" >&2
  exit 1
fi
