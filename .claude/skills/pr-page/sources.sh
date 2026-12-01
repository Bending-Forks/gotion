#!/usr/bin/env bash
# Prints what the pr-page skill reads before writing the text of the page of pull request N: its description, with the
# branches it goes from and into, the full message of each commit and the patch of each file. Lock files and patches
# longer than MAX_PATCH_LINES (300) are left out with their length, so that a large pull request doesn't flood the context.
# Uses only the REST API through gh api, which also works where GraphQL is blocked.
set -euo pipefail
n=${1:?usage: sources.sh <PR number>}
repo=${GH_REPO:-Bending-Forks/gotion}
max=${MAX_PATCH_LINES:-300}

# gh api, with its stderr shown only on failure: it prints hints there that would end up in the context of the reader
err=$(mktemp); trap 'rm -f "$err"' EXIT
api() { gh api "repos/$repo/$1" --paginate --jq "$2" 2>"$err" || { cat "$err" >&2; exit 1; }; }

api "pulls/$n" '"==> description of #\(.number), \(.head.ref) into \(.base.ref) <==\n\n\(.body // "(none)")"'
api "pulls/$n/commits" '.[] | "\n==> commit \(.sha[0:7]) <==\n\n\(.commit.message)"'
api "pulls/$n/files" '.[] | "\n==> diff of \(.filename) (\(.status), +\(.additions) −\(.deletions)) <==\n\n" +
  if (.filename | test("(^|/)(package-lock\\.json|go\\.sum|go\\.work\\.sum)$")) then "(lock file, left out)"
  elif .patch == null then "(no patch: binary, or too large for the API)"
  elif (.patch | split("\n") | length) > '"$max"' then "(patch of \(.patch | split("\n") | length) lines, left out: read it with git diff if the text needs it)"
  else .patch end'
