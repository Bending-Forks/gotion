---
name: report-thread
description: Review one or more threads of the Gotion report - a topic followed across the chapters of docs/ and the code that implements it - for inconsistencies with the code or between chapters, passages a reader could misread and repetitions to keep, cut or replace with a link, then apply the points the user approves, condense the sections the thread owns as far as they go and commit locally for the user to read the diff. Use it for the "Report: revisione thread" tasks of the Tasks Tracker, when asked to check part of the report against the code or to slim it down, and to list the threads that can be taken now.
---

# A thread of the report

The report is too long to review together with its code in one session, so `threads.md`, next to this file, splits it into threads: a topic followed through every chapter that tells it and the code that implements it. Each section of `docs/`, or each paragraph where a long section has no subheadings, belongs to exactly one thread, the only one that changes it; the other threads read it. Each thread has a task in the Tasks Tracker, named `Report: revisione thread Txx <name>`, with its "Blocked by": a thread comes after the threads that own the concepts it links to, so it finds their home already decided.

`docs/index.md`, `docs/introduction.md` and the includes of `docs/analysis.md` belong to no thread: every thread reads them and reports what it finds there, none changes them.

`docs/devops.md` is final as it is: its threads still check it against the code, but change it only to fix a serious inconsistency. No other point and no condensation touches it.

## Rules

- **The report follows the code as it is.** Where they disagree, the point changes the report. When the code has a serious problem that deserves a fix of its own, the point also proposes a Bug task (below); whether the report meanwhile describes the current behaviour is the user's call on that point.
- **Each repetition is judged on its own:** keep it when the reader needs it there to follow the passage, cut it when it adds nothing, or replace it with a link to the section that tells the fact. Never leave two versions that say different things.
- **Headings never change** (`.claude/rules/report.md`): no section added, removed, renamed or moved. So a link to the section of another thread stays valid while that thread rewrites it.
- **Text of another thread.** If its owner is Not started or In progress, write what you found in the owner's *Notes from other threads* in `threads.md` and leave the text alone. If its owner is Done, the change is a point of this session like any other, made within the owner's *Decisions*, and its decision goes under the owner.
- **The decisions of the threads already done hold.** Don't propose again what their *Decisions* settled, such as a repetition kept on purpose.
- The skill changes only `docs/` and `threads.md`, never code. The rules of the report hold: `.claude/rules/report.md`, one line per paragraph as in `.claude/rules/markdown.md` (a wrapped paragraph you change is joined into one line), no figures that change at every pull request, the reasons of an ADR only true ones.

## Which threads can be taken

With no thread ids in the arguments, list the thread tasks:

```sh
ntn api v1/data_sources/30cf720c-4b16-8292-af30-07ac9991dc17/query -X POST \
  -d '{"filter":{"property":"Task name","title":{"starts_with":"Report: revisione thread"}},"sorts":[{"property":"Task name","direction":"ascending"}]}' \
  | jq -r '.results[] | [.id, (.properties["Task name"].title | map(.plain_text) | join("")), .properties.Status.status.name,
      .properties["still Blocked By Count"].formula.number, ([.properties.Assignee.people[].name] | join(","))] | @tsv'
```

A thread can be taken when it is Not started and its count of open blockers is 0, or when it is In progress and assigned to `NOTION_USER_ID` (a session to resume). Propose how to group the free ones by the weight in `threads.md`: one L alone, or up to three S and M together. Ask which to take.

## Steps

1. **Claim.** Run the query above and check that every thread given can be taken. Set each task In progress and assign it to `NOTION_USER_ID`, so that no one else takes it:

   ```sh
   ntn api v1/pages/<task-id> -X PATCH \
     -d '{"properties":{"Status":{"status":{"name":"In progress"}},"Assignee":{"people":[{"id":"'"$NOTION_USER_ID"'"}]}}}'
   ```
2. **Worktree.** `scripts/new-worktree.sh docs/review-<ids>`, such as `docs/review-t01-t12`, and work only there.
3. **Map.** Read in `threads.md` the sections of the threads taken, and the *Decisions* and *Notes from other threads* of every thread.
4. **Report.** Find each owned section with `grep -n` on its heading, or on the bold lead of its paragraph, and read it by line range. Then grep the terms of the thread in `docs/*.md` and `docs/_includes/*.md` to find where other sections tell the same facts, and read those lines too. For a search too broad for grep, ask an `Explore` subagent on Sonnet for file and line.
5. **Code.** Check every claim of the owned sections against the code: names, files, values, defaults, libraries, behaviour, the order of the steps. Read the files the sections name and the folders of the thread in the map, by range.
6. **Points.** Show one numbered list per thread (`T01.1`, `T01.2`, ...), inconsistencies first. Each point gives:
   - its kind: inconsistency (report against code, or chapter against chapter), possible misreading (an ambiguous passage, a term missing from the glossary), or repetition;
   - where: `file:line` in `docs/`, and `file:line` in the code for an inconsistency;
   - what is wrong, in one or two lines;
   - the proposal: the new wording in short, the cut, or the section to link; for a cut or a link, about how many words it saves;
   - for a serious problem of the code, the Bug task it proposes.

   Then list apart the points on the home page, the introduction and the analysis, which stay a report for the user, and the notes for threads not done yet. **Stop:** the user approves, drops or changes each point.
7. **Apply** the approved points. In `threads.md`, under the thread: one line per decision in *Decisions* (a fact and the section that tells it, or a repetition kept and why), and the notes for other threads in theirs, each separated from the next by a blank line so that git merges the pull requests of different threads. Replace the `None yet.` of a list with its first line.
8. **Bug tasks.** Create in the Tasks Tracker the approved ones: `Task name` naming the service, `Target` the service or package, `Task type` 🐞 Bug, `Status` Not started, `Priority` by how serious it is, and in the body the `file:line` and what is wrong.
9. **Commit the points.** A signed commit `docs(report): ...` with the approved points of every thread taken, not pushed, so that the condensation gets a diff of its own.
10. **Condense.** Rewrite each owned section, the approved points included, in the fewest words that keep what it tells: summarize until a further cut would lose a fact the reader needs. Keep:
    - the facts a reader comes to the section for, and those that other sections link to or that a test, a scenario or a decision depends on;
    - the reason of each choice, and the links to user stories, QA scenarios, ADRs and other sections;
    - the terms of the glossary and of the domain model, with the meaning they have there;
    - what the *Decisions* of the thread keep on purpose.

    Cut first a sentence that restates the heading or the sentence before, a lead-in or a closing summary, a second example of the same rule, a detail of the code that nothing above depends on, a list of names the code already holds. Only the text of the paragraphs changes: headings, anchors and the links between sections stay. There are no points to approve: the user reads the diff of the commit.
11. **Prose.** Pass the files of `docs/` changed since `origin/main` (`git diff --name-only origin/main -- docs`) through the `humanize` subagent, with the worktree. Without subagents (Codex, agy): `claude -p --agent humanize "<files and worktree>"`.
12. **Check.** `jekyll build --strict_front_matter --source docs --destination "$(mktemp -d)"` builds the report; `node --test "tests/*.test.mjs"` runs `tests/`.
13. **Commit the condensation.** A signed commit `docs(report): condense ...` with the condensation and the changes of the humanizer, not pushed.
14. **Wrap up** and stop: the points applied, the words of the owned files before and after (`git show origin/main:<file> | wc -w` and `wc -w <file>`), the Bug tasks created, the notes left for other threads, and the two commits for the user to read with `git show`. What the user asks to change goes in a new commit. When asked to publish: push, open a pull request whose description links the Notion task of every thread taken (the `notion.yml` workflow moves them to Done when it reaches `main`), then the `pr-page` subagent.
