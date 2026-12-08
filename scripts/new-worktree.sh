#!/usr/bin/env bash
# Create a git worktree next to the main checkout for a task branch: the existing branch (local or on origin)
# if there is one, otherwise a fresh branch from origin/main; or for the branch of a pull request, given its number.
# Usage: scripts/new-worktree.sh <type>/<task> | <pull request>   e.g. scripts/new-worktree.sh docs/hexagonal
set -euo pipefail

usage="usage: $0 <type>/<task> | <pull request>   e.g. $0 docs/hexagonal, $0 145"
warn() { echo "warning: $*" >&2; }
die() { echo "$*" >&2; exit 1; }

# The main checkout, also when the script runs from a worktree
common=$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)
repo=${common%/.git}
has() { git -C "$repo" rev-parse -q --verify "$1" >/dev/null; }

arg=${1:-} pr=
if [[ $arg =~ ^[0-9]+$ ]]; then
  pr=$arg
  info=$(cd "$repo" && gh pr view "$pr" --json headRefName,isCrossRepository --jq '"\(.headRefName) \(.isCrossRepository)"')
  read -r branch fork <<<"$info"
  [[ $fork == false ]] || die "the branch of pull request #$pr is not on origin: it comes from a fork"
else
  branch=$arg
  [[ $branch == ?*/?* ]] || die "$usage"
fi
dir=$(dirname "$repo")/$(basename "$repo")-${branch#*/}

git -C "$repo" fetch --prune origin
# The local main only fast-forwards: the worktree starts from origin/main anyway, the main checkout from its main
if [[ $(git -C "$repo" branch --show-current) == main ]]; then
  git -C "$repo" merge -q --ff-only --no-autostash origin/main
else
  git -C "$repo" fetch -q . origin/main:main
fi 2>/dev/null || true
[[ $(git -C "$repo" rev-parse main) == $(git -C "$repo" rev-parse origin/main) ]] ||
  warn "local main left apart from origin/main: it has local commits, or changes in the main checkout are in the way"

local_ref=refs/heads/$branch remote_ref=refs/remotes/origin/$branch
[[ -z $pr ]] || has "$remote_ref" || die "the branch of pull request #$pr, $branch, is not on origin: deleted after the merge?"
if has "$local_ref"; then
  if ! has "$remote_ref"; then
    warn "using existing $branch, found only locally: never pushed, or deleted on origin (merged PR?)"
  else
    read -r ahead behind < <(git -C "$repo" rev-list --left-right --count "$local_ref...$remote_ref")
    if ((ahead || behind)); then
      warn "using existing local $branch, which differs from origin: $ahead ahead, $behind behind"
    else
      warn "using existing $branch, local and origin in sync"
    fi
  fi
  git -C "$repo" worktree add "$dir" "$branch"
elif has "$remote_ref"; then
  warn "using existing $branch from origin, tracked by a new local branch"
  git -C "$repo" worktree add --track -b "$branch" "$dir" "$remote_ref"
else
  warn "$branch not found locally or on origin: creating it from origin/main"
  git -C "$repo" worktree add --no-track "$dir" -b "$branch" origin/main
fi
(cd "$dir" && npm install)
# A link, so a change in the main checkout reaches every worktree
[[ ! -f $repo/CLAUDE.local.md ]] || ln -s "$repo/CLAUDE.local.md" "$dir/"

echo
echo "Ready. Start Claude Code (claude), Codex (codex) or agy (agy) in the worktree:"
printf '  cd %q\n' "$dir"
[[ ! -f $repo/.agents/local.env ]] || {
  echo "Codex and agy take the variables of .agents/local.env only from the shell that starts them:"
  printf '  set -a; . %q; set +a\n' "$repo/.agents/local.env"
}
