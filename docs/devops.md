---
title: DevOps
icon: rocket
nav_order: 5
---

A change to Membership can break Editing even when nobody has touched the TypeScript code. Revising this paragraph triggers the report build without starting Kafka on the pull request. Both arrive as pull requests in the same repository. This chapter follows how we decide what to test, what can reach `main` and what an administrator can install from a given commit.

## Project Structure

We keep the services, web client, shared libraries, deployment manifests and report in one Git repository. A pull request can change a service's API, update its consumers and revise the acceptance scenarios together. The commit also identifies the source of every image in an installation.

![Go modules, npm workspaces and contracts in the Gotion repository]({{ '/assets/devops/monorepo.svg' | relative_url }})

We give each service, the web client and each shared library a directory and a dependency manifest. `go.work` joins the four Go domain services, the gateway and the chassis. The npm workspaces in `package.json` join Editing, the CRDT package and the web client. Editing runs the CRDT on Node.js and the client bundles it for the browser ([Multiplatform](implementation.html#multiplatform)).

Each service owns its database migrations and publishes its specifications under `api/`. Consumers keep examples of the messages they rely on under the provider's `api/contracts/`. This layout makes dependencies visible to the [pipeline](#pipeline-design) without a second list of provider and consumer pairs. The [hexagonal architecture](design.html#hexagonal-architecture) determines where the generated code belongs inside a service.

On 17 December 2026, [`01c81f4`](https://github.com/Bending-Forks/gotion/tree/01c81f441906b04ca2781491f3c73e6faefa41c8) on `main` held 776 text files with 111,105 lines. SLOC (source lines of code) counts the lines that are neither blank nor only a comment, so a line of code with a trailing comment counts. In Markdown, JSON and lockfiles, which have no comments, it counts every line that is not blank. The count leaves out images, videos, the web font and symbolic links.

| Category | What it holds | Files | Lines | Share | SLOC |
|---|---|---:|---:|---:|---:|
| Tests | Unit, integration, contract, end-to-end, load and Kubernetes tests with their helpers, and the tests of the repository's own scripts and checks | 194 | 38,559 | 34.7% | 33,534 |
| Production code | Services, shared packages and web client, SQL included | 204 | 20,514 | 18.5% | 15,621 |
| Generated code | Go and TypeScript generated from OpenAPI, JSON Schema and SQL | 48 | 13,882 | 12.5% | 10,325 |
| Lockfiles | `package-lock.json`, `go.sum`, `go.work.sum` | 9 | 13,503 | 12.2% | 13,503 |
| Report and documentation | `docs/` with the SVG and draw.io sources of its pictures, READMEs, `CONTRIBUTING.md` | 83 | 8,544 | 7.7% | 7,043 |
| DevOps | Workflows and their scripts, Dockerfiles, Compose, Kubernetes and monitoring, Git hooks, linter, Renovate and Codecov configuration | 68 | 5,782 | 5.2% | 5,020 |
| Agent setup | Rules, skills and subagents for coding agents | 50 | 3,918 | 3.5% | 2,859 |
| Test data | Contract examples, fitness function fixtures, benchmark results | 51 | 2,585 | 2.3% | 2,560 |
| API specifications | OpenAPI, AsyncAPI and the JSON Schemas of events | 22 | 2,429 | 2.2% | 2,429 |
| Configuration and build | Go modules, npm manifests, TypeScript, Vite and code generator configuration | 41 | 1,136 | 1.0% | 1,083 |
| shadcn/ui | Components copied into the web client | 6 | 253 | 0.2% | 232 |
| **Total** | | **776** | **111,105** | **100%** | **94,209** |

Tests hold 33,534 SLOC, more than twice the 15,621 of production code. Of these, 24,080 test the services, the shared packages and the client. The rest drive the whole system through browsers, Compose and Kubernetes, generate load, or check the specifications, the fitness functions and the scripts of the repository. Generators turn 2,429 lines of specifications, plus the SQL queries and schemas, into 13,882 lines that nobody edits by hand, and [CI](#quality-assurance) fails when regenerating them changes a committed file.

We wrote the [`report-thread` skill](https://github.com/Bending-Forks/gotion/blob/main/.claude/skills/report-thread/SKILL.md) to guide coding agents through a one-time review. The report and the code it describes were too large to check in one session, so we split the review into 16 threads. In each thread we followed a topic across chapters and checked the claims against the code. The final thread (T16) checked links and matched [Future works](conclusions.html#shortcuts-in-the-code) to the limits marked in the code. We keep the skill to document the procedure and the [thread map](https://github.com/Bending-Forks/gotion/blob/main/.claude/skills/report-thread/threads.md) to show what we checked, where we chose to explain each topic and why.

## VCS & Repo

We use trunk-based development. `main` is the only long-lived branch. We open a short-lived branch for each change, such as `feat/…` or `docs/…`, and submit a pull request. Separate Git worktrees let us work on several tasks in parallel, including tasks we give to coding agents, without sharing uncommitted files.

We sign our commits and follow Conventional Commits. A local hook checks the title as we commit. CI repeats the check for every commit in the pull request because contributors can skip local hooks. The [release job](#semver-and-releases) uses the same titles to decide which components to release.

![From a pull request through review and a fast-forward merge to delivery on main]({{ '/assets/devops/pull-request.svg' | relative_url }})

GitHub protects `main` against deletion and force pushes. It requires a linear history, signed commits, one approval, resolved review threads and a passing `success` check from GitHub Actions on a branch up to date with `main`. Once a pull request is ready for review and passes CI, the `review` job asks the other team members to review it. Pushing another commit dismisses the approval.

We integrate our changes with [`scripts/ff-merge.sh`](https://github.com/Bending-Forks/gotion/blob/main/scripts/ff-merge.sh). If `main` has advanced, the script rebases the topic branch. Rebasing changes commit identities and signs the new commits with the operator's key, so the script asks before rewriting someone else's commits. It pushes the updated branch with `--force-with-lease` and stops for another CI run and review.

Once the branch is current, the script checks CI and approval and advances `main` to the reviewed commit by fast-forward. This preserves the signatures of the commits that passed review. Renovate handles its own pull requests by squash after the required checks and approval.

## Quality Assurance

CI checks the [quality attributes](analysis.html#quality-attributes) with static analysis and [automated tests](implementation.html#testing).

| Check | What fails the build |
|---|---|
| Code | `go vet`, golangci-lint or ESLint reports a violation, or `go test -race` detects a race. |
| Architecture | depguard or dependency-cruiser flags a forbidden import or misses a deliberate violation. |
| Specifications and generation | Redocly rejects an OpenAPI or AsyncAPI specification, or regenerating code from specifications and SQL changes committed files. |
| [Contracts](implementation.html#contract-tests) | A provider or consumer breaks a shared example. |
| Dependencies | A changed dependency violates BR-06's license policy or `npm find-dupes` finds a removable duplicate. |
| Collaboration (QA-05) | Browsers disagree on page content or lose acknowledged edits after concurrent changes or a disconnection. |
| Recovery (QA-04) | After a crash, Editing loses acknowledged edits, interrupts the other replica or needs over 60 s to recover. |
| Deployment | Installation exceeds 600 s (QA-08) or a fresh cluster fails to restore users' data from backup (BR-04). |

**Adding a block type (QA-09)** should affect only its definition and rendering. ESLint forbids imports of individual block types in the CRDT, session log and Editing repositories. Fixtures test forbidden imports in representative files from each area. Reviewers check for direct tag comparisons and schema changes.

### Test coverage

On 15 December 2026, Codecov reported **89.8% line coverage** for [`49909b2`](https://app.codecov.io/gh/Bending-Forks/gotion/commit/49909b2eac17b5ff39eea18b8c8d59e11f8e3c20) on `main`. Only the 10,119 fully covered lines count toward that percentage. Tests partially covered 310 lines and missed 843.

| Module | Codecov | Module tool |
|---|---:|---|
| Account (888 lines) | 78.7% | 82.9% statements |
| Membership (627 lines) | 78.1% | 82.4% statements |
| Discussion (567 lines) | 75.7% | 80.3% statements |
| Notification (227 lines) | 79.3% | 79.4% statements |
| Gateway (208 lines) | 67.8% | 70.2% statements |
| Chassis (523 lines) | 87.0% | 91.2% statements |
| Editing (2,967 lines) | 94.9% | 95.8% lines, 96.4% branches |
| CRDT package (3,024 lines) | 97.6% | 98.4% lines, 96.7% branches |
| Web client (2,241 lines) | 87.4% | 92.9% lines, 85.4% branches |
| **Total** (**11,272** lines) | **89.8%** | — |

[`scripts/coverage.sh`](https://github.com/Bending-Forks/gotion/blob/main/scripts/coverage.sh) includes PostgreSQL and Kafka integration tests and counts source files the tests never load. It excludes generated code and test helpers. Go measures statements. For TypeScript, c8 (Editing and CRDT) and Vitest (client) map V8 coverage back to source lines.

In the Go services and gateway, `main.go` accounts for 221 of 423 missed lines. Coverage excludes startup smoke tests. The gateway's entry point alone spans 61 of 208 lines. Of the client's 171 missed lines, 147 are in `.tsx` files. Chromium tests cover some separately.

[Coverage](https://app.codecov.io/gh/Bending-Forks/gotion) guides test reviews. We set no merge threshold because a test can execute a line without checking its effect.

At the same commit, Bundle Analysis measured 6.1 MB of client files (1.9 MB gzipped). Opening the editor loaded 1.9 MB of JavaScript and CSS (0.58 MB gzipped). Emoji translations and syntax highlighting load on demand.

## CI/CD

We use [GitHub Actions](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/ci.yml) to answer two questions. On a pull request, can we integrate this change safely? On `main`, can someone install the resulting system? The first determines whether we can merge. The second determines whether we publish.

![GitHub Actions jobs for pull requests, delivery on main and the separate coverage workflow]({{ '/assets/devops/ci-cd.svg' | relative_url }})

### Pipeline design

Opening, reopening or updating a pull request starts CI. Marking a draft ready for review also starts a run, with a wider test matrix. A newer run cancels unfinished work on the same pull request. Each push to `main` gets its own run so a later push cannot interrupt a publication.

We select work **inside the workflow**. If a path filter prevented the workflow from starting, even a documentation change could wait indefinitely for the required `success` check. Instead, `changes` compares the branch with its merge base and passes the selected modules and jobs to GitHub Actions. A move counts at both paths, so the module that lost a file also gets tested.

The [selection rules](https://github.com/Bending-Forks/gotion/blob/main/.github/scripts/changes.mjs) use the workspaces and the contract directories. Three changes illustrate the difference.

| Change in a pull request | Work selected in addition to the common checks |
|---|---|
| A paragraph in `docs/devops.md` | Build the report with Jekyll. A change to a Gherkin feature also runs the system tests because they execute those scenarios. |
| [Editing’s role lookup example](https://github.com/Bending-Forks/gotion/blob/main/services/membership/api/contracts/editing/get-role.json) in Membership | Test Membership and the consumers of its API, including Editing. Both language suites run, along with code generation, system and Kubernetes checks. |
| The shared CRDT package | Test all npm workspaces. Build and exercise the system because both Editing and the client use the package. |

A change to `ci.yml` or the selection script enables every group of checks. We also test the selection rules themselves. A mistake there could make a pull request look healthy simply by skipping the test that would expose a regression.

**Build matrix.** For each selected language, one job per operating system and runtime version tests all selected modules together. A job per module would repeat checkout, tool installation and database startup. We cache downloaded dependencies and let the test runners parallelize work within each job.

| Pull request | Systems | Runtime versions |
|---|---|---|
| Draft, by default | Linux | Go 1.26.0 and latest Node.js 24.x |
| Ready for review | Linux | Go 1.26.0 and latest stable Go, Node.js 24.15.0 and latest 24.x |
| `full-matrix` label, including drafts | Linux, macOS, Windows | Both versions of each runtime |

We request the full matrix for changes sensitive to paths, processes or build tools. Adding the label alone starts no run. The next push picks it up. On Linux, Docker Compose starts PostgreSQL and Kafka for integration tests. On macOS and Windows the jobs skip tests that need these Linux containers. The matrix therefore checks portability of the build and the remaining tests across all three systems.

### Continuous Integration

On every pull request, `changes`, `licenses` and `commits` can start independently. The repository tests in `test` run after `changes` even when it selects no application modules. Jobs that depend only on the selection can then run in parallel.

| Job | Responsibility |
|---|---|
| `commits`, `licenses` | Check commit titles and the licenses of added or updated dependencies. |
| `test` | Run the repository's Node.js tests. When npm workspaces are selected, also lint TypeScript, check architecture rules and look for duplicate dependencies. |
| `go`, `go-lint` | Vet, build and test selected Go modules with race detection during tests. Lint all Go modules whenever any is selected. |
| `node` | Type-check and test selected npm workspaces. When the client is selected, build it with Vite and scan the bundle for hard-coded external requests. |
| `generated` | Regenerate Go and TypeScript code across the repository whenever either language is selected. A consumer can generate types from another module's API. |
| `compose` | Start the development servers, check Kafka topic creation and wait for healthy containers. |
| `system` | Build all seven images and run acceptance, authorization, cross-service and Chromium tests against the Compose installation. Save browser traces on failure. |
| `kubernetes` | Run the manifests on a fresh kind cluster, test routing and recovery and verify that data survives pod replacement. |
| `install` | Exercise the [installation procedure](#installation-and-upgrades), monitoring and backup restoration on a clean runner. |
| `site` | Build the report with Jekyll in strict front matter mode. |

The two cluster jobs cover different risks. For example, changing Editing's source selects `kubernetes`. It loads the pull request's images into kind and runs the [chaos test](implementation.html#chaos-test-of-editing) while collaborators type. Changing the load generator also selects this job because the chaos test uses it. Changes to the Kubernetes manifests select both cluster jobs. The installer must still be able to provision a cluster from scratch.

The `success` job always evaluates its 13 dependencies. A failed or cancelled job fails the check. A job skipped by the selection rules is acceptable. This gives the branch ruleset one stable check even when we extend the matrix. On a green pull request ready for review, `review` requests approval.

### Continuous Delivery

The protected branch already carries the change checked on the pull request. In `ci.yml`, every push to `main` runs `site` and `install` before `success`. A documentation change goes through the same installation check as a service change because we publish a complete set of images for each commit.

The `install` job builds the seven images locally, removes the runner's preinstalled `kind` and `kubectl`, then runs `deploy/kubernetes/install.sh --local --tag <commit>`. The 600 s budget applies to the installer. The preceding image builds and subsequent tests run outside that budget.

After the administrator can sign in, a smoke test registers a user and opens the root page of their first workspace over HTTPS. Another test checks Prometheus targets, the Grafana dashboard and alert rules, including whether deliberately slow renders trigger alerts. Finally, the job writes data across all five services, backs it up, recreates the cluster and checks that the users can read the restored data.

Once `success` passes, two jobs can publish in parallel.

- `deploy` sends the report built by `site` to GitHub Pages.
- `publish` builds the seven images in parallel and pushes them to GitHub Container Registry (GHCR). Every image receives the same commit tag, so one identifier selects the entire system. Existing commit tags are left in place on a rerun.

The cluster checks and `publish` share a [composite action](https://github.com/Bending-Forks/gotion/blob/main/.github/actions/image/action.yml) and a layer cache per image. **Installation and publication are separate builds of the same commit.** The pipeline does not compare their digests. The subsequent `release` job reuses the image already in GHCR.

The workflow starts with read access to repository contents. Only `publish` and `release` receive package write access, and both run on `main`. Pull requests can exercise the build without publishing a package. Each self-hosting administrator decides when to upgrade their installation.

### Dependencies and automation

We commit `package-lock.json` so `npm ci` installs the resolved versions of direct and transitive dependencies and rejects a manifest that disagrees with the lockfile. Go selects module versions from the requirements in `go.mod` across `go.work`. We track `go.sum` and `go.work.sum` to verify downloads. For container bases we pin release tags or digests. A maintainer can republish a release tag, so only a digest fixes the exact image.

[Renovate](https://github.com/Bending-Forks/gotion/blob/main/renovate.json) groups routine non-major updates weekly and refreshes the npm lockfile. Major updates require a decision in the Dependency Dashboard before a pull request opens. We keep Node.js on the 24 series because Editing depends on native Kafka bindings. Dependabot alerts prompt separate security fixes from Renovate. Each update goes through CI and review.

GitHub Dependency Review checks new dependencies against our AGPL-3.0 license policy. An unknown license blocks the check until we review the dependency and record an exception or remove it. CodeQL reports findings independently of `success`. Secret scanning with push protection can stop a push containing a recognized credential.

Two other workflows run independently so an outage of either external service cannot block the required check.

- [`coverage.yml`](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/coverage.yml) runs on every push to `main` and on pull requests changing the measurement itself. `measure` runs all module suites. `coverage` uploads complete reports from passing runs, `tests` sends test results including failures, and `bundle` measures the client build. Forks without the Codecov secret skip uploads.
- [`notion.yml`](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/notion.yml) labels pull requests and links them to the tasks in their descriptions. The team can see the CI result, review and time to merge alongside each task. A merge closes a linked task once it has no open pull requests left. Coding agents help summarize the changes on the page. The workflow maintains the status from GitHub.

## SemVer and releases

The commit tag identifies a set of images we can deploy together. Each component also has a semantic version that tells consumers what changed. We publish one image per component at each commit and version the six services, including the gateway, and the web client independently. Editing and the client still upgrade together because they share the document protocol and block schema.

After publication, [`release.mjs`](https://github.com/Bending-Forks/gotion/blob/main/.github/scripts/release.mjs) looks at the commits since each component's last release. It considers the component directory, shared packages of its language and common build inputs. For example, a security fix marked `fix(deps)` that changes `package-lock.json` can release both Editing and the web client. A documentation change alone produces no new semantic version.

| Highest-impact change since the previous release | Version change |
|---|---|
| Breaking change marked with `!` or a `BREAKING CHANGE` footer | Major, or minor while the major version is zero |
| `feat` | Minor |
| `fix` or `perf` | Patch |
| Only routine maintenance, documentation, tests or refactoring | No release |

The first qualifying release is `0.1.0`. For example, a feature after `account/v0.1.0` produces `account/v0.2.0` and adds `0.2.0` to the Account image in GHCR. The GitHub Release contains the changelog grouped by breaking changes, features and fixes.

The major version stayed at 0 during the whole prototype, so a breaking change raised only the minor version and `release.mjs` could not reach `1.0.0` on its own. A `Release-As: <version>` footer sets the version directly. On the next push to `main`, every component gets that version, whether or not its files changed, and its changelog lists what changed since its previous release. The release job fails if the version is not higher than a component's last release. The commit that taught `release.mjs` the footer also carried `Release-As: 1.0.0`, which released the delivered version. After that, a breaking change raises the major version.

Release jobs run one at a time per component. Creating the Git tag and GitHub Release first lets a retry find the version assigned to that commit and finish tagging the image without rebuilding it. If the version already exists in GHCR, the job compares its digest with the commit tag and fails on a mismatch.

## Deployment

Gotion is self-hosted. We supply the images, manifests and installation command. The administrator controls the host, credentials, backups and choice of commit. The [deployment guide](https://github.com/Bending-Forks/gotion/blob/main/deploy/README.md) gives the commands for each environment.

### Containerization

We build one image per service and one for the web client. All builds start at the repository root so Docker can see the shared packages. The Dockerfiles copy dependency manifests before application sources. Editing a handler can therefore reuse the layer that downloaded the dependencies.

| Workload | What the runtime image contains |
|---|---|
| Go services and gateway | A statically linked binary copied from the builder into a distroless image. |
| Editing | Node.js 24, the TypeScript sources, migrations, shared CRDT and production dependencies, including the native Kafka binding. |
| Web client | The static files built by Vite, served by unprivileged nginx. |

The application containers run as non-root users and receive configuration and credentials at startup. During development, the root `compose.yaml` provides PostgreSQL and Kafka for local processes and integration tests. [`deploy/compose/`](https://github.com/Bending-Forks/gotion/tree/main/deploy/compose) also starts the applications, with a single Editing instance. Only the web container exposes a host port. Its nginx forwards `/v1` to the gateway, keeping the client and API on one origin.

### Kubernetes

Our reference installation runs on a single-node kind cluster. The [Kustomize manifests](https://github.com/Bending-Forks/gotion/tree/main/deploy/kubernetes) also support an existing cluster with an Ingress controller.

![HTTPS routing, workloads, persistent volumes and monitoring on the single-node Kubernetes deployment]({{ '/assets/devops/deployment.svg' | relative_url }})

**Routing and credentials.** Traefik accepts HTTPS connections, sends `/v1` traffic including WebSockets to the gateway and serves other paths through the web client. It reads routes from a file and mounts the TLS Secret in its own namespace. It needs no Kubernetes API permissions to read application credentials. The services receive configuration from ConfigMaps and credentials from Secrets.

The gateway authenticates requests and supplies the identity trusted by the services. The cluster currently lacks NetworkPolicies between pods. A pod inside the cluster could contact an internal service directly and supply its own identity. This limits the protection offered by the external entry point.

**Workload identity.** Stateless services, the gateway and the web client use Deployments. Kafka and the five PostgreSQL servers use StatefulSets with persistent volumes. Editing also uses a StatefulSet, for a different reason. The gateway assigns each page to an instance by hash and needs to find that same instance after a restart ([State and scaling](design.html#state-and-scaling)).

A headless Service gives `editing-0` and `editing-1` stable DNS names. `Parallel` pod management lets each pod start and recover independently. Startup and liveness probes check `/health/live`. The readiness probe checks PostgreSQL and Kafka connectivity and waits for the pod to replay its pages. Both pods share one physical node.

On the reference host each Editing replica has a limit of 500 millicores and 512 MiB of memory. The Go workloads have the same CPU limit and 128 MiB each. Each database has 256 MiB of memory and a 1 GiB data volume. The [reference configuration](https://github.com/Bending-Forks/gotion/blob/main/tests/load/results/README.md#machine-and-deployment) lists the remaining resource limits.

**Monitoring.** The installation includes Prometheus with persistent storage and Grafana with dashboards and alerts provisioned from the repository. Prometheus scrapes each Editing instance by name every 15 s, so a missing replica remains visible as a failed target. Administrators reach both tools through `kubectl port-forward`. [Monitoring](implementation.html#monitoring) describes the 30-day objectives and alerts.

### Installation and upgrades

On a clean Linux host with Docker, the administrator runs one command from the repository root.

```sh
deploy/kubernetes/install.sh
```

The installer uses the full commit ID of its checkout as the tag for all seven images. This keeps an older checkout paired with its own code as `main` advances. Publication can still be in progress, so the installer checks that GHCR has all seven images before changing the cluster. It can reuse the nearest complete publication only across changes to the report, the root README and `CONTRIBUTING.md`, or the root `.claude/` instructions. Otherwise it stops so an older image cannot run against new manifests or migrations. Without Git metadata or the Git executable, it uses the tag in `kustomization.yaml`. An explicit `--tag` overrides the selection.

The installer downloads missing kind and kubectl binaries and verifies their checksums. It creates the cluster, generates credentials and a self-signed TLS certificate, installs Traefik and applies the manifests with one commit tag for all seven images. Each service migrates its database on startup. The installer waits for HTTPS, signs in the initial administrator and checks for an Admin role in the workspace directory. QA-08 gives this sequence 600 s. [Continuous Delivery](#continuous-delivery) describes how we check it before publication.

On Windows the containers need Docker Desktop on WSL 2, and `deploy/kubernetes/install.ps1` replaces the command. It checks that WSL 2 has a Linux distribution, that Docker Desktop is running and that the distribution can reach it. If something is missing, it says how to fix it and stops before changing anything. Otherwise it runs the same `install.sh` inside the distribution, so the installation stays one script. CI tests the checks with fake `wsl` and `docker` commands and never runs a real WSL, since the Linux runners have none.

**Why backups interrupt service.** A database dump includes events waiting in a service's outbox. An event already published to Kafka may still be waiting for a consumer. A fresh installation starts with an empty broker, so restoring the databases alone could lose the effect of that event.

For this reason, `backup.sh create` stops the gateway, waits for consumers to catch up, stops the remaining application workloads and checks again for pending events. It saves the five database dumps, initial administrator credentials and image tag. Stopping writes lets us restore all five databases to the same point in time (BR-04). The backup contains credentials and needs protection.

Before an upgrade, the administrator takes a backup, checks out the target commit and runs `install.sh --tag <commit>` against the same cluster. Migrations go forward. Rolling back requires a clean installation at the old tag and restoration of the previous backup, losing writes made since then. A PostgreSQL major upgrade also requires a data migration.

**Upgrade limit.** Commit [`dae264e`](https://github.com/Bending-Forks/gotion/commit/dae264e) consolidated the migrations of Account, Membership and Editing. Neither an in-place upgrade nor a backup can cross that change. Moving an older installation across it requires starting with an empty database and losing the existing data.

## Benchmark

The reference run met the latency targets for remote edits, page opening and server acknowledgement. **Local rendering missed QA-01 with five concurrent editors.** Measuring the browser separately from the server made that difference visible.

### Machine, deployment and seeded workspace

On 15 December 2026 we tested commit [`2db9dca`](https://github.com/Bending-Forks/gotion/commit/2db9dca356ff81998b5f85d4b95b73a11e38c383) on a Linux laptop with an Intel Core i7-13650HX and 15.31 GiB of RAM. A single kind node hosted the [deployment](#deployment) above. Installation with local image builds took 229 s. The laptop already had kind and kubectl, so the clean-host check for QA-08 remains with CI.

The [load generator](implementation.html#load-generator-and-reference-dataset) seeded 50 members, 1,000 pages and 100,000 blocks through the public interfaces. Ten pages held 500 blocks each, five per Editing replica. We used those pages for the collaboration and page-opening measurements. The [benchmark records](https://github.com/Bending-Forks/gotion/tree/main/tests/load/results) contain the seed, commands, environment, raw measurements and remaining percentiles.

### Runtime scenario results

We measured local typing in Chromium first with one editor, then with four additional headless collaborators each sending two operations per second. Browser measurements include the work of updating the page. The browser measures acknowledgement (ack) from submission until it receives confirmation of persistence. For QA-02 the browser estimates remote latency by adding its last measured round trip to the interval from receipt to paint.

| Scenario (samples) | Observed | Target and result |
|---|---|---|
| QA-01 · Local render, solo (151) | p95 43.0 ms | ≤ 50 ms · Pass |
| QA-01 · Local render, five editors (154) | p95 74.0 ms | ≤ 50 ms · **Fail** |
| QA-01 · Browser ack, solo (151) | p95 50.4 ms | ≤ 500 ms · Pass |
| QA-01 · Browser ack, five editors (154) | p95 112.7 ms | ≤ 500 ms · Pass |
| QA-02 · Remote render, five editors (527) | p95 137.7 ms, p99 182.3 ms | ≤ 300 ms, ≤ 1 s · Pass |
| QA-03 · Sidebar under load (20) | p95 1,048 ms | ≤ 1.5 s · Pass |
| Direct navigation, idle (20) | p95 1,031 ms | Reference only |
| QA-04 · Recovery after a process crash (3) | Max 11.464 s, no lost edits | ≤ 60 s, no lost edits · Pass |
| QA-06 · Demotion to Viewer until edit refusal (50) | p99 512.6 ms | ≤ 1 s · Pass |
| QA-06 · Removal until WebSocket closure (50) | p99 521.8 ms | ≤ 1 s · Pass |

With five editors, only 70.13% of local renders finished within 50 ms, down from 99.34% in the solo run. The median fell from 33.0 to 30.9 ms. Looking only at the median would have hidden the slowdown in the slowest edits.

In a separate five-editor run without browser rendering, the server acknowledged all 587 operations and all clients converged. The two browser runs used different pages of the same size, and we collected no browser trace. The measurements alone cannot isolate the cause of the slowdown. The [experiments](implementation.html#experiments) compare the network, CRDT and browser measurements.

For QA-03 we opened each of the ten pages twice with a cold cache. Ten editors were active across both replicas during the sidebar test. We measured direct navigation separately without concurrent load because QA-03 specifically requires a sidebar click. For QA-06 we timed revocation on active sessions. The [authorization tests](implementation.html#authorization-matrix) separately check whether each operation is allowed.

### QA-04 crash recovery

Recovery met the 60 s target after all three [process crashes](implementation.html#crash-recovery-before-and-after-seeding-the-workspace) on a reachable node. In the slowest run, `editing-0` was ready 3.633 s after the crash. The last affected editor received an acknowledgement for a new edit 11.464 s after the crash. All acknowledged edits survived. On `editing-1`, no client reconnected and the longest gap between acknowledgements was 271 ms.

### Observed Prometheus histograms and SLOs

Across both browser runs, Prometheus recorded 84.56% of local renders within 50 ms against a 95% objective. We kept the objective unchanged because normal operation includes collaboration. The other five indicators recorded 100% good events over the observed samples. A 15 s scrape interval can miss a short restart, and one session cannot establish compliance over 30 days. We use the crash test for individual recoveries and [monitoring](implementation.html#monitoring) for trends on a running installation.

### Queries between services

On 16 December we tested [`e30e85f`](https://github.com/Bending-Forks/gotion/commit/e30e85fc801f1e6893437627a75e99041f6e6d9c) with the same seed and ten active editors. A probe inside the cluster issued each of nine queries 3,000 times on a reused connection and 3,000 times with a new connection including DNS lookup.

All 54,000 requests received a response. Every p99.9 stayed below 25 ms, yet the slowest response took 201.9 ms. For example, a role lookup took up to 110.1 ms. Editing allows 250 ms for that call including a retry, leaving time within the 500 ms acknowledgement budget. In a separate restart test, Membership answered again within 2.2 s in all three trials. The [per-query results](https://github.com/Bending-Forks/gotion/blob/main/tests/load/results/README.md#queries-between-services) informed the [timeouts and retry policy](design.html#dependencies-at-run-time).
