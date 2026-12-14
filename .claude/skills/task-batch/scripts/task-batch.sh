#!/usr/bin/env bash
# Tools of the task-batch skill; launchers such as nightly-claude use them too. Runs with the bash 3.2 of macOS.
#
#   task-batch.sh config                            the configuration, after checking NOTION_API_TOKEN and NOTION_USER_ID
#   task-batch.sh tracker DIR                       reads the Tasks Tracker into DIR/candidates.json and DIR/in-progress.json;
#                                                   1 if no task is eligible, 2 if ntn fails
#   task-batch.sh batch [--points N] DIR ID...      the longest prefix of the IDs that keeps the rules of the batch, with
#                                                   at most N points (BATCH_POINTS otherwise)
#   task-batch.sh reviewers [AGENT...]              the agents that can review (claude, codex, agy): models, efforts, usage
#   task-batch.sh check-reviewer AGENT MODEL EFFORT 1 and why, if AGENT cannot review with MODEL at EFFORT
#   task-batch.sh review AGENT MODEL EFFORT WORKTREE PROMPT OUT
#                                                   starts a reviewer outside the session, in the background
#   task-batch.sh review-wait OUT                   its verdict {clean, issues}; 3 and "running" if it is still at work
#                                                   after REVIEW_WAIT seconds, 1 if it failed
#   task-batch.sh proposals FILE                    the Linked tasks section of the pull request, from the proposals in
#                                                   FILE; 1 and why if an edit does not fit its task, 2 if ntn fails
#   task-batch.sh pending-proposals TASK            the unapplied proposals of merged PRs and the proposals of open PRs
#                                                   found in the comments of TASK, with their edits from GitHub; 2 if ntn fails
set -uo pipefail

BATCH_POINTS=${BATCH_POINTS:-8}   # the most story points (Effort) in a batch, that is in a pull request
MAX_TASKS=${MAX_TASKS:-3}         # the most tasks in a batch
REVIEW_ROUNDS=${REVIEW_ROUNDS:-3} # the most review rounds; 0: no review
REVIEW_WAIT=${REVIEW_WAIT:-540}   # seconds review-wait waits: a foreground command of Claude Code lasts 10 minutes at most
# The main checkout of the repository, even from one of its worktrees
REPO=${GOTION_REPO:-$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)}
REPO=${REPO%/.git}
TRACKER=30cf720c-4b16-8292-af30-07ac9991dc17
# The Notion-Version of .github/scripts/notion.mjs: the Markdown of a description, and so its digest, may change with it
NOTION_VERSION=2026-03-11
SCHEMA=$(cd "$(dirname "$0")" && pwd -P)/review-schema.json
EFFORTS='low medium high xhigh max ultra' # every effort, in order

need() { [[ -n ${!1:-} ]] || { echo "missing $1: put it in .agents/local.env of the main checkout (Prerequisites in SKILL.md)" >&2; exit 1; }; }

# Rows of the tracker → the Not started Vibecodabile tasks that are free or assigned to $me, in timeline order (Due
# date, then Priority), with the titles of the blockers not yet Done.
read -r -d '' CANDIDATES_JQ <<'EOF'
def title: .properties["Task name"].title | map(.plain_text) | join("");
(map({key: .id, value: {s: .properties.Status.status.name, t: title}}) | from_entries) as $all
| [ .[]
    | select(.properties.Status.status.name == "Not started" and .properties.Vibecodabile.checkbox)
    | select((.properties.Assignee.people | length) == 0 or any(.properties.Assignee.people[]; .id == $me))
    | { id, url, title: title,
        due: .properties["Due date"].date.start,
        priority: .properties.Priority.select.name,
        estimate: .properties.Effort.number,
        target: .properties.Target.select.name,
        open_blockers: [ .properties["Blocked by"].relation[].id
                         | select($all[.].s != "Done") | ($all[.].t // "(task not visible: \(.))") ],
        truncated: .properties["Blocked by"].has_more }
    | .eligible = (.open_blockers == [] and (.truncated | not)) | del(.truncated) ]
| sort_by(.due // "9999-12-31", ({"High": 0, "Medium": 1, "Low": 2}[.priority // ""] // 3))
EOF

# Selection → its longest prefix that keeps the rules of the batch: the Target of the first task, at most $max points
# of Effort and $maxn tasks. The first task always stays; one without Effort or Target goes alone.
read -r -d '' BATCH_JQ <<'EOF'
($c[0] | map({key: .id, value: .}) | from_entries) as $by
| reduce .[] as $id ({tasks: [], points: null, target: null, closed: false};
    $by[$id] as $x
    | if .closed then .
      elif .tasks == [] then .tasks = [$id] | .points = $x.estimate | .target = (if $x.estimate then $x.target else null end)
      elif .target != null and $x.target == .target and $x.estimate != null and .points + $x.estimate <= $max
           and (.tasks | length) < $maxn
        then .tasks += [$id] | .points += $x.estimate
      else .closed = true end)
| {tasks, points}
EOF

tracker() {
  local dir=$1 cursor="" page=$1/page.json n m
  need NOTION_API_TOKEN; need NOTION_USER_ID; export NOTION_API_TOKEN
  : >"$dir/tracker.jsonl"
  while :; do
    ntn datasources query "$TRACKER" --limit 100 ${cursor:+--start-cursor "$cursor"} --json </dev/null >"$page" \
      || { echo "reading the tracker with ntn failed"; return 2; }
    cat "$page" >>"$dir/tracker.jsonl"
    [[ $(jq -r .has_more "$page") == true ]] || break
    cursor=$(jq -r .next_cursor "$page")
  done
  jq -s '[.[].results[]]' "$dir/tracker.jsonl" | jq --arg me "$NOTION_USER_ID" "$CANDIDATES_JQ" >"$dir/candidates.json"
  jq -s -c '[.[].results[] | select(.properties.Status.status.name == "In progress")
    | {id, title: (.properties["Task name"].title | map(.plain_text) | join("")), assignees: [.properties.Assignee.people[].id]}]' \
    "$dir/tracker.jsonl" >"$dir/in-progress.json"
  read -r n m < <(jq -r '[.[] | select(.eligible)] | "\(length) \(map(select(.estimate == null)) | length)"' "$dir/candidates.json")
  echo "tracker: $(jq length "$dir/candidates.json") tasks flagged and free, $n eligible ($m without Effort)"
  (( n > 0 )) && return 0
  echo "no eligible task. Open blockers of the first 10 tasks of the timeline:"
  jq -r '[.[0:10][].open_blockers[]] | group_by(.) | sort_by(-length) | .[] | "  \(length)× \(.[0])"' "$dir/candidates.json"
  return 1
}

batch() {
  if [[ ${1:-} == --points ]]; then
    [[ ${2:-} =~ ^[0-9]+$ ]] || { echo "--points takes a number of story points" >&2; return 2; }
    BATCH_POINTS=$2; shift 2
  fi
  local dir=$1 bad; shift
  bad=$(jq -nr --slurpfile c "$dir/candidates.json" '[$c[0][].id] as $ok | $ARGS.positional[] | select(IN($ok[]) | not)' --args "$@")
  [[ -z $bad ]] || { echo "not among the candidates: $bad" >&2; return 1; }
  jq -nc '$ARGS.positional' --args "$@" \
    | jq -c --slurpfile c "$dir/candidates.json" --argjson max "$BATCH_POINTS" --argjson maxn "$MAX_TASKS" "$BATCH_JQ"
}

# Claude is logged in if a minimal call to Haiku succeeds; the call also reports the usage of the subscription.
claude_entry() {
  command -v claude >/dev/null || return 0
  local d; d=$(mktemp -d)
  (cd "$d" && claude -p --model haiku --strict-mcp-config --output-format stream-json --verbose "Reply only: ok" >probe.jsonl 2>/dev/null)
  jq -Rn --arg efforts 'low medium high xhigh max' '[inputs | fromjson?] as $e
    | if any($e[]; .type == "result" and .subtype == "success" and (.is_error | not)) | not then empty else
      ($e | map(select(.type == "rate_limit_event")) | last | .rate_limit_info.unifiedWindows // {}) as $w
      | { provider: "claude",
          usage: (if $w.five_hour then {five_hour: ($w.five_hour.utilization * 100 | floor),
                    seven_day: (($w.seven_day.utilization // 0) * 100 | floor), resets_at: $w.five_hour.resetsAt,
                    status: $w.five_hour.status, as_of: null} else null end),
          models: [{id: "opus", name: "Opus 5.5"}, {id: "sonnet", name: "Sonnet 5.5"}] | map(. + {efforts: ($efforts | split(" "))}),
          suggested: {model: "opus", effort: "xhigh"} } end' "$d/probe.jsonl"
  rm -rf "$d"
}

# Codex keeps its models in models_cache.json, where the first three it shows in its picker, by priority, are the reviewers;
# the usage of each session is in the session's log, and the newest log of the last week that recorded the usage gives it,
# with its time.
codex_entry() {
  command -v codex >/dev/null && codex login status >/dev/null 2>&1 || return 0
  local home=${CODEX_HOME:-$HOME/.codex} f usage=null
  while IFS= read -r f; do
    usage=$(grep '"rate_limits"' "$f" | tail -n 1 | jq -c '.timestamp as $t | .payload.rate_limits
      | [.primary, .secondary] | map(select(. != null)) as $w
      | def win(m): ($w | map(select(.window_minutes == m))[0]) // {};
        def pct: if . == null then null else floor end;
        {five_hour: (win(300).used_percent | pct), seven_day: (win(10080).used_percent | pct),
         resets_at: win(300).resets_at, status: null, as_of: $t}') && break
    usage=null
  done < <(find "$home/sessions" -name '*.jsonl' -mtime -7 -exec ls -t {} + 2>/dev/null)
  jq -c --argjson usage "$usage" '(.models // .) as $all
    | [$all[] | select(.visibility == "list")] | sort_by(.priority) | .[:3]
    | map({id: .slug, name: .display_name, efforts: [.supported_reasoning_levels[] | .effort // .]}) as $models
    | if $models == [] then empty
      else {provider: "codex", usage: $usage, models: $models, suggested: {model: $models[0].id, effort: "high"}} end' \
    "$home/models_cache.json" 2>/dev/null
}

# agy lists its models with the effort in the ID, as gemini-4-neon-high; it reports no usage.
agy_entry() {
  command -v agy >/dev/null || return 0
  local list; list=$(agy models 2>/dev/null) || return 0
  printf '%s\n' "$list" | jq -Rn --arg efforts "$EFFORTS" '($efforts | split(" ")) as $order
    | [inputs | split("\t") | select(length == 2)] as $rows
    | [ ["gemini-4-neon", "gemini-4-carbon"][] as $m
        | [$order[] as $e | select(any($rows[]; .[0] == "\($m)-\($e)")) | $e] as $efforts
        | select($efforts != [])
        | {id: $m, name: ($rows | map(select(.[0] | startswith("\($m)-")))[0][1] | sub(" \\([^)]*\\)$"; "")), efforts: $efforts} ]
    | if . == [] then empty
      else {provider: "agy", usage: null, models: ., suggested: {model: "gemini-4-neon", effort: "high"}} end'
}

reviewers() {
  local a
  (( $# )) || set -- claude codex agy
  for a in "$@"; do
    case $a in
      claude) claude_entry ;; codex) codex_entry ;; agy) agy_entry ;;
      *) echo "unknown agent: $a (claude, codex or agy)" >&2; return 2 ;;
    esac
  done | jq -sc .
}

check_reviewer() {
  local list why
  list=$(reviewers "$1") || return 2
  why=$(jq -r --arg a "$1" --arg m "$2" --arg e "$3" '(.[0] // null) as $x
    | if $x == null then "\($a) is not installed or not logged in"
      else ($x.models | map(select(.id == $m))[0]) as $model
      | if $model == null then "\($a) has no model \($m): \($x.models | map(.id) | join(", "))"
        elif ($model.efforts | any(. == $e)) | not then "\($m) has no effort \($e): \($model.efforts | join(", "))"
        else empty end end' <<<"$list")
  [[ -z $why ]] || { echo "$why" >&2; return 1; }
}

# The reviewer runs detached from the caller and writes into OUT: result.json with {clean, issues}, its log, and exit
# with its status once it ends. Codex and agy get the instructions of the reviewer agent at the top of the prompt;
# Claude loads the agent itself.
review() {
  local agent=$1 model=$2 effort=$3 wt=$4 prompt=$5 out=$6 rules
  case $agent in claude | codex | agy) ;; *) echo "unknown agent: $agent (claude, codex or agy)" >&2; return 2 ;; esac
  mkdir -p "$out" && rm -f "$out/exit" "$out/result.json"
  rules=$(awk 'f > 1; /^---$/ { f++ }' "$wt/.claude/agents/reviewer.md") # the body, after the front matter
  (
    cd "$wt" || exit 1
    case $agent in
      codex)
        { printf '%s\n\n' "$rules"; cat "$prompt"; } \
          | codex exec -C "$wt" -s read-only -m "$model" -c "model_reasoning_effort=\"$effort\"" \
            --output-schema "$SCHEMA" -o "$out/last.json" >"$out/log" 2>&1 \
          && cp "$out/last.json" "$out/result.json" ;;
      agy)
        agy --model "$model-$effort" --mode plan --output-format json --json-schema "$SCHEMA" \
          -p "$rules"$'\n\n'"$(cat "$prompt")" >"$out/raw.json" 2>"$out/log" \
          && jq -e .structured_output "$out/raw.json" >"$out/result.json" ;;
      claude)
        claude -p --agent reviewer --model "$model" --effort "$effort" --permission-mode auto --output-format json \
          --json-schema "$(cat "$SCHEMA")" <"$prompt" >"$out/raw.json" 2>"$out/log" \
          && jq -e .structured_output "$out/raw.json" >"$out/result.json" ;;
    esac
    echo $? >"$out/exit"
  ) </dev/null >/dev/null 2>&1 &
}

review_wait() {
  local out=$1 waited=0
  while [[ ! -f $out/exit ]] && (( waited < REVIEW_WAIT )); do sleep 1; waited=$((waited + 1)); done
  [[ -f $out/exit ]] || { echo running; return 3; }
  if [[ $(cat "$out/exit") == 0 && -s $out/result.json ]]; then
    jq -c . "$out/result.json"
  else
    echo "the reviewer failed:" >&2
    tail -n 20 "$out/log" >&2
    return 1
  fi
}

# Proposals [{task, title, why, edits: [{old_str, new_str}]}] → the Linked tasks section: each task with why and its
# edits as a diff, then the hidden block that .github/scripts/notion.mjs applies at the merge, where each task carries the
# digest of the description its edits were written on. A "-->" in the JSON would end the HTML comment, so it is escaped.
read -r -d '' SECTION_JQ <<'EOF'
def diff: [(.old_str | split("\n") | map("- " + .)), (.new_str | split("\n") | map("+ " + .))] | add | join("\n");
"## Linked tasks\n\n" + $intro + "\n\n"
+ (map("### \(.title)\n\n\(.why)\n\n" + (.edits | map("````diff\n\(diff)\n````\n") | join("\n"))) | join("\n"))
+ "\n<!-- linked-tasks\n" + (map({task, sha256, edits}) | tojson | gsub("-->"; "--\\u003e")) + "\n-->"
EOF
INTRO='When this pull request reaches `main`, the `notion.yml` workflow applies these edits to the descriptions of the tasks below, to each task only if it is still Not started and either its description has not changed since the proposal or every edited passage still matches once; otherwise it leaves a comment on the task. If the pull request is closed without a merge, nothing changes.'

sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1; }

# Notion applies an edit only where its old_str is, and refuses one that matches several places: each must be in the
# description of its task exactly once, the description read as the workflow reads it, in Notion-flavored Markdown.
proposals() {
  local file=$1 pages='{}' task page problems
  need NOTION_API_TOKEN; export NOTION_API_TOKEN
  for task in $(jq -r '.[].task' "$file" | sort -u); do
    page=$(ntn api --notion-version "$NOTION_VERSION" "v1/pages/$task/markdown" markdown_version==v2 </dev/null) \
      || { echo "reading the task $task with ntn failed" >&2; return 2; }
    pages=$(jq -c --arg t "$task" --arg s "$(jq -j .markdown <<<"$page" | sha256)" --argjson p "$page" \
      '.[$t] = {markdown: $p.markdown, sha256: $s}' <<<"$pages")
  done
  # The workflow settles a task once, so the edits of a second entry for the same task, with or without the dashes of
  # its id, would be lost
  problems=$(jq -r --argjson pages "$pages" '(.[] | .task as $t | .edits[]
    | if (.old_str | type) != "string" or .old_str == "" or (.new_str | type) != "string"
      then "\($t): an edit without old_str or new_str"
      else .old_str as $o | ($pages[$t].markdown | indices($o) | length) as $n
        | select($n != 1) | "\($t): \($o | tojson) is in the description \($n) times, not once" end),
    (group_by(.task | gsub("-"; ""))[] | select(length > 1) | "\(.[0].task): \(length) entries, put all its edits in one")' "$file")
  [[ -z $problems ]] || { echo "$problems" >&2; return 1; }
  jq -r --argjson pages "$pages" --arg intro "$INTRO" "map(.sha256 = \$pages[.task].sha256) | $SECTION_JQ" "$file"
}

# Comments of a task → the pull requests whose proposal was not applied at the merge or has no outcome comment yet, in
# the order they first appeared. Applied proposals and pull requests closed without a merge are dropped; a merge outcome
# after a close (closed, reopened, merged) wins.
read -r -d '' PENDING_JQ <<'EOF'
def parse:
  if test("^🤖 Proposta di aggiornamento della descrizione da https://\\S+?:") then
    capture("^🤖 Proposta di aggiornamento della descrizione da (?<pr>https://\\S+?):\\s*(?<rest>.*)$"; "s") + {op: "propose"}
  elif test("^🤖 Al merge di https://\\S+?:") then
    capture("^🤖 Al merge di (?<pr>https://\\S+?):\\s*(?<rest>.*)$"; "s") + {op: "merged"}
  elif test("^🤖 Alla chiusura di https://\\S+?:") then
    capture("^🤖 Alla chiusura di (?<pr>https://\\S+?):\\s*(?<rest>.*)$"; "s") + {op: "closed"}
  else null end;
def applied: startswith("descrizione aggiornata con la proposta di aggiornamento") and (contains(", tranne queste modifiche:") | not);
reduce (.[].results[] | (.rich_text | map(.plain_text) | join("")) | parse | select(. != null)) as $c (
  {order: [], by: {}};
  (if .by[$c.pr] then .order else .order + [$c.pr] end) as $order
  | (.by[$c.pr] // {pr: $c.pr, kind: null, reason: null, summary: null}) as $cur
  | ($cur |
      if $c.op == "propose" then
        .summary = $c.rest | if .kind == null or .kind == "dropped" then .kind = "pending" else . end
      elif $c.op == "merged" then
        if ($c.rest | applied) then .kind = "applied" | .reason = null
        else .kind = "unapplied" | .reason = $c.rest end
      else
        if .kind == null or .kind == "pending" then .kind = "dropped" else . end
      end) as $next
  | {order: $order, by: (.by + {($c.pr): $next})}
)
| .by as $by | [ .order[] | $by[.] | select(.kind == "unapplied" or .kind == "pending") ]
EOF

# Extracts the edits for $task from the Linked tasks hidden block of $info.body, matching task ids with or without dashes.
read -r -d '' EDITS_JQ <<'EOF'
(($task | gsub("-"; "") | ascii_downcase) as $want
 | ($info.body // "" | gsub("\r\n"; "\n")) as $body
 | (if ($body | test("(?m)^## Linked tasks$[\\s\\S]*?<!-- linked-tasks\\n[\\s\\S]*?\\n-->"))
    then ($body | capture("(?m)^## Linked tasks$[\\s\\S]*?<!-- linked-tasks\\n(?<json>[\\s\\S]*?)\\n-->").json | try fromjson catch null)
    else null end)
 | if type == "array" then (map(select((.task | type) == "string" and (.task | gsub("-"; "") | ascii_downcase) == $want))[0].edits // null) else null end) as $edits
EOF

pending_proposals() {
  local task=$1 dir cursor="" page raw pr kind info unapplied='[]' open='[]' state
  need NOTION_API_TOKEN; export NOTION_API_TOKEN
  dir=$(mktemp -d)
  : >"$dir/comments.jsonl"
  while :; do
    page=$dir/page.json
    ntn api v1/comments "block_id==$task" page_size==100 ${cursor:+"start_cursor==$cursor"} </dev/null >"$page" \
      || { rm -rf "$dir"; echo "reading the comments of $task with ntn failed" >&2; return 2; }
    cat "$page" >>"$dir/comments.jsonl"
    [[ $(jq -r .has_more "$page") == true ]] || break
    cursor=$(jq -r .next_cursor "$page")
    [[ -n $cursor && $cursor != null ]] || break
  done
  jq -s "$PENDING_JQ" "$dir/comments.jsonl" >"$dir/pending.json" || { rm -rf "$dir"; return 2; }
  while IFS= read -r raw; do
    [[ -n $raw ]] || continue
    pr=$(jq -r .pr <<<"$raw")
    kind=$(jq -r .kind <<<"$raw")
    if info=$(gh pr view "$pr" --json title,state,mergedAt,body </dev/null 2>/dev/null) && jq -e 'type == "object"' <<<"$info" >/dev/null 2>&1; then
      if [[ $kind == pending ]]; then
        state=$(jq -r 'if .state == "MERGED" or .mergedAt != null then "MERGED" elif .state == "CLOSED" then "CLOSED" else "OPEN" end' <<<"$info")
        case $state in
          CLOSED) continue ;;
          MERGED)
            unapplied=$(jq -c --arg task "$task" --argjson item "$raw" --argjson info "$info" \
              "$EDITS_JQ | . + [{pr: \$item.pr, title: \$info.title, reason: \"PR mergiata senza commento di esito su Notion.\", summary: \$item.summary, edits: \$edits}]" <<<"$unapplied") ;;
          OPEN)
            open=$(jq -c --arg task "$task" --argjson item "$raw" --argjson info "$info" \
              "$EDITS_JQ | . + [{pr: \$item.pr, title: \$info.title, summary: \$item.summary, edits: \$edits}]" <<<"$open") ;;
        esac
      else
        unapplied=$(jq -c --arg task "$task" --argjson item "$raw" --argjson info "$info" \
          "$EDITS_JQ | . + [{pr: \$item.pr, title: \$info.title, reason: \$item.reason, summary: \$item.summary, edits: \$edits}]" <<<"$unapplied")
      fi
    else
      echo "warning: reading $pr with gh failed" >&2
      if [[ $kind == pending ]]; then
        open=$(jq -c --argjson item "$raw" --arg err "reading $pr with gh failed" \
          '. + [{pr: $item.pr, title: null, summary: $item.summary, edits: null, error: $err}]' <<<"$open")
      else
        unapplied=$(jq -c --argjson item "$raw" --arg err "reading $pr with gh failed" \
          '. + [{pr: $item.pr, title: null, reason: $item.reason, summary: $item.summary, edits: null, error: $err}]' <<<"$unapplied")
      fi
    fi
  done < <(jq -c '.[]' "$dir/pending.json")
  rm -rf "$dir"
  jq -cn --arg task "$task" --argjson unapplied "$unapplied" --argjson open "$open" \
    '{task: $task, unapplied: $unapplied, open: $open}'
}

case ${1:-} in
  config)
    need NOTION_API_TOKEN; need NOTION_USER_ID
    printf '%s\n' "NOTION_USER_ID=$NOTION_USER_ID" "GOTION_REPO=$REPO" "BATCH_POINTS=$BATCH_POINTS" \
      "MAX_TASKS=$MAX_TASKS" "REVIEW_ROUNDS=$REVIEW_ROUNDS" ;;
  tracker) tracker "${2:?the folder}" ;;
  batch) shift; batch "$@" ;;
  reviewers) shift; reviewers "$@" ;;
  check-reviewer) check_reviewer "${2:?the agent}" "${3:?the model}" "${4:?the effort}" ;;
  review) review "${2:?the agent}" "${3:?the model}" "${4:?the effort}" "${5:?the worktree}" "${6:?the prompt}" "${7:?the output folder}" ;;
  review-wait) review_wait "${2:?the output folder}" ;;
  proposals) proposals "${2:?the file of the proposals}" ;;
  pending-proposals) pending_proposals "${2:?the task id}" ;;
  *) sed -n '3,18s/^# \{0,1\}//p' "$0" >&2; exit 2 ;;
esac
