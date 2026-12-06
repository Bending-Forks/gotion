---
name: ci-cd
description: Change the GitHub Actions workflows - add or change a job of the CI, run jobs only for what a pull request changes, test matrices, caching, the check of generated code, building and publishing images from main, releases. Use it for any task on `.github/workflows/`.
---

# CI/CD

How the pipeline works and why is in *CI/CD* (`docs/devops.md`); the ruleset and the merge flow are in the Git workflow of `CLAUDE.md`. Update that section in the same PR as the workflow.

## Rules of the pipeline

- **`success` collects every job.** A new job goes into its `needs`. It must always report, so a workflow is never filtered with `paths:` on its trigger: skip inside it: the `changes` job picks the jobs a pull request needs, with the rules of `.github/scripts/changes.mjs` (tested in `tests/changes.test.mjs`), and each job has an `if:` on its output. A job that runs only for its part gets a value in `jobs()` of the script, with a test, a line in the `outputs` of `changes`, and its `if:`; a new module needs nothing, since the script reads `go.work` and the npm workspaces. Renaming `success` breaks the ruleset of `main`.
- **A reviewer sees only green pull requests.** The `review` job, after `success`, asks the team for a review once a pull request ready for review passes: the members are the `@` lines of `.github/reviewers`, minus the author. A new member is one more line there. Don't rename it `CODEOWNERS`: GitHub would ask those owners before the CI has run.
- **Pull requests verify, `main` delivers.** Checks run on `pull_request`. `main` only takes a fast-forward of a branch that is already green, so it doesn't run them again. Whatever publishes (the report, images, releases) runs on a push to `main`, after `success`, and nowhere else: a pull request never sees the secrets.
- **Releases follow the Conventional Commits.** The `release` job, after `publish`, releases each service and the client on its own, with the rules of `.github/scripts/release.mjs`: a tag `<name>/v<version>`, a GitHub Release with the changelog, and the version added to the image already published, never built again. The tag comes first, so a rerun finishes a release and no later push gives its version to another commit. Its matrix is the list of `publish`, taken by a YAML anchor, and `tests/changes.test.mjs` checks it.
- **A pull request rehearses the delivery.** It builds what it changes without publishing (`system` every image when one changes, `site` the report), so a broken Dockerfile fails before the merge.
- **Every run starts from a clean runner.** The workflow installs everything it needs, with the versions the repository declares (`go.work`, the lockfiles), and uses `npm ci`.
- **Caching** goes through the setup actions (`cache: npm`, `cache-dependency-path` for Go), never by hand.
- **Matrices** over operating systems and runtime versions only where the result can differ, as for the services (ADR-04). `go` and `node` run on Linux, with one release of their runtime in a draft and two once the pull request is ready for review (the `releases` output of `changes`); macOS and Windows join only when the pull request has the `full-matrix` label (the `os` output), from the next push: put it on a change that may behave differently on another system, such as file paths, processes or the build. Each tests all the modules `changes` picked in one job per system and release, not one job per module: the setup would repeat for each, and the macOS runners are few.
- **Least privilege.** `permissions: contents: read` at the top of the workflow, widened only in the job that needs it (`pages: write`, `packages: write`).
- **Repeated steps** become a composite action in `.github/actions/<name>/action.yml`, or a YAML anchor when what repeats is one value within a workflow, such as the inputs of a step or a matrix list (GitHub takes no merge key `<<`); repeated jobs become a reusable workflow.
- **No `schedule:` trigger in `ci.yml`.** In a public repository GitHub disables a workflow with a scheduled trigger after 60 days without activity, and a disabled workflow runs on no event at all: the CI would stop.
- An `if:` that mixes events (`push` and `pull_request`) must be read for both, as the condition of `deploy` shows.
