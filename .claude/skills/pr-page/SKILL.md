---
name: pr-page
description: Write or rewrite the body of the Notion page of a Gotion pull request, in the Pull Requests database, with an Italian summary passed through the humanizer skill, the files touched with their lines, and each commit in plain words with its files and lines. Use it right after opening a pull request or pushing to one (rebase included), or when asked to fill or refresh the page of a PR. In Claude Code it runs through the pr-page subagent.
---

# The page of a pull request on Notion

In Claude Code, unless you are the `pr-page` subagent, don't follow these steps yourself: launch that subagent (`.claude/agents/pr-page.md`) with the number of the pull request, not in the background, and report its answer. It runs them on Sonnet in a fresh context, so the session doesn't reread all of its own context at every step of the writing. Codex and agy have no subagents and follow the steps themselves.

The `notion.yml` workflow creates a page for each pull request in the Pull Requests database (data source `41df720c-4b16-8170-9dac-000beab87160`) and keeps its properties in step with GitHub. It never touches the body: this skill writes it. Rewrite the whole body every time, since a push or a rebase changes the commits.

The body is in Italian, like the rest of the Notion workspace, even though the repo is in English.

1. **Facts and sources.** Run `d=$(mktemp -d) && .claude/skills/pr-page/facts.sh <N> > "$d/page.md" && .claude/skills/pr-page/sources.sh <N> > "$d/sources.md" && wc -l "$d/sources.md"`. `facts.sh` writes into `page.md` the body with the exact files and lines of the PR and of each commit, plus two placeholders: `_(riassunto)_` and one `_(descrizione)_` per commit. Leave the numbers, the file lists and the headings as they are. `sources.sh` writes into `sources.md` what the text comes from: the description of the PR with the branches it goes from and into, the full message of each commit and the diff, without lock files and patches longer than 300 lines. Read `sources.md` whole before writing, with the Read tool, in parts with its offset and limit when it is too long for one read, or with `sed -n` where there is no Read tool. Don't print it with `cat` and don't cut it with `head` or `tail`: of a long command output Claude Code shows only the beginning. Write from all of it: the description says why, the diff says what changed. If a patch left out matters to the text, read it from any checkout of the repository, with the two branches of the first line: `git fetch -q origin <base> <head> && git diff origin/<base>...origin/<head> -- <file>`. Both scripts use only the REST API through `gh api`: `gh pr` needs GraphQL, which some environments block.
2. **Write the text.**
   - In place of `_(riassunto)_`: three to five sentences on what the PR changes and why, for a reader who hasn't seen the code. Name the parts of the project it touches, not the files: the file table follows.
   - In place of each `_(descrizione)_`: one short sentence, in plain words, on what that commit does. Prefer an everyday word to a technical one when both work.
   - Put file and folder names in backticks even in the prose: Notion turns a bare `CLAUDE.md` into a link to a website.
3. **Humanize.** Pass the summary and the descriptions through the humanizer skill (the `humanizer` plugin that `.claude/settings.json` enables), then put the result back in `page.md`.
4. **Find the page.** Query the data source with the filter `{"filter":{"property":"Number","number":{"equals":<N>}}}`: with the Notion MCP, or with `ntn api v1/data_sources/41df720c-4b16-8170-9dac-000beab87160/query -d '<filter>'`. The page id is in `results[0].id`. If there is no page yet, the workflow is still creating it: wait 30 seconds and try again, up to three times.
5. **Write the page.** With the Notion MCP, `notion-update-page` with `replace_content` and the content of `page.md`; otherwise `ntn pages edit <page-id> < "$d/page.md"`. Don't change the properties: the workflow owns them.
