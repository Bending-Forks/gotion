---
title: DevOps
icon: rocket
nav_order: 5
---

Changing a Membership contract can break Editing without touching TypeScript. Revising this paragraph adds just the report build to the common pull request checks. The same pipeline decides what to test on a pull request and what to publish from `main`.

## Project Structure

A single Git repository lets us change a service API, its consumers and their acceptance scenarios in one pull request. The commit identifies the source of every image in an installation.

![Go modules, npm workspaces and contracts in the Gotion repository]({{ '/assets/devops/monorepo.svg' | relative_url }})

Each module has its own dependency manifest. `go.work` joins the four Go domain services, gateway and chassis. npm workspaces join Editing, the web client and their [shared CRDT](implementation.html#multiplatform).

The five domain services own their database migrations. Each provider keeps specifications in `api/` and consumers contribute [examples](implementation.html#contract-tests) under `api/contracts/`. The [pipeline](#pipeline-design) reads these directories to find affected consumers.

## VCS & Repo

We use trunk-based development. Short-lived branches such as `feat/…` and `docs/…` reach `main` through pull requests. Separate Git worktrees isolate concurrent tasks, including work with coding agents.

We configure Git to sign commits. A local hook checks Conventional Commit titles and CI repeats the check for every commit in the pull request. The [release job](#semver-and-releases) uses commit messages to select version changes.

![From a pull request through review and a fast-forward merge to delivery on main]({{ '/assets/devops/pull-request.svg' | relative_url }})

GitHub prevents deletion and force pushes on `main`. It requires signed commits, linear history, one approval, resolved review threads and a green `success` check on an up-to-date branch. After CI passes on a non-draft pull request, `review` requests a review from the other team members. A new push dismisses approval.

If the base has advanced, [`ff-merge.sh`](https://github.com/Bending-Forks/gotion/blob/main/scripts/ff-merge.sh) rebases the branch. With automatic signing enabled, Git signs the rewritten commits with the operator's key. The script asks before rewriting another author's commits, pushes with `--force-with-lease` and stops for fresh checks and approval.

Once current, the script checks approval and advances the base by fast-forward, preserving the reviewed signatures. It runs `gh pr checks` without `--required`, so even an optional check can delay this step. Renovate squash-merges its own approved updates after checks pass.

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

[GitHub Actions](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/ci.yml) checks whether a proposed change can merge. On `main` it verifies installation before publishing the report and images.

![GitHub Actions jobs for pull requests, delivery on main and the separate coverage workflow]({{ '/assets/devops/ci-cd.svg' | relative_url }})

### Pipeline design

Opening, reopening, updating or marking a pull request ready starts CI. A newer run cancels unfinished work on that pull request. Each push to `main` gets a separate run so publication can finish.

We select jobs inside the workflow so even a documentation change receives the required `success` check. [`changes.mjs`](https://github.com/Bending-Forks/gotion/blob/main/.github/scripts/changes.mjs) compares the branch with its merge base, counting both paths of a move. It reads module manifests and contract directories to select the work below.

| Change in a pull request | Work selected in addition to the common checks |
|---|---|
| A paragraph in `docs/devops.md` | Build the report. A change to a Gherkin feature also runs the system tests. |
| [Editing's role lookup example](https://github.com/Bending-Forks/gotion/blob/main/services/membership/api/contracts/editing/get-role.json) | Test Membership and its consumers across Go and TypeScript. Regenerate code and run system and Kubernetes checks. |
| The shared CRDT | Test all npm workspaces and run system and Kubernetes checks. |

Changing `ci.yml` or the selection script enables every group. Tests cover the selection rules themselves because a skipped suite can hide a regression.

**Build matrix.** Each combination of language, operating system and runtime version shares one job across the selected modules. That way the modules share setup and database startup costs while their tests can run in parallel.

| Pull request | Systems | Runtime versions |
|---|---|---|
| Draft, by default | Linux | Go 1.26.0 and latest Node.js 24.x |
| Ready for review | Linux | Go 1.26.0 and latest stable Go, Node.js 24.15.0 and latest 24.x |
| `full-matrix` label, including drafts | Linux, macOS, Windows | Both versions of each runtime |

We use `full-matrix` for platform-sensitive changes. Adding the label does not start a run. It takes effect on the next one. Only Linux starts PostgreSQL and Kafka for integration tests. macOS and Windows check build portability and run the remaining tests.

### Continuous Integration

The selection, license and commit checks can start together. Repository tests always follow selection, even when no application module changed. Other selected jobs can run in parallel.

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

Editing and load generator changes trigger `kubernetes` because the [chaos test](implementation.html#chaos-test-of-editing) uses both. Changes to the manifests also trigger `install` to check provisioning from scratch.

`success` evaluates all dependencies even after a failure. It accepts skipped jobs but fails on any failure or cancellation. This keeps the required check stable as the matrix evolves.

### Continuous Delivery

Every push to `main` runs `site` and `install`, even for documentation changes. To check [QA-08](analysis.html#deployability), `install` builds the seven images locally, removes the runner's `kind` and `kubectl`, then runs `deploy/kubernetes/install.sh --local --tag <commit>`. The 600 s budget covers installation with images already available. Image builds and subsequent tests fall outside it.

A smoke test registers a user and opens their root page over HTTPS. The job checks Prometheus targets, Grafana panels and alerts under deliberately slow renders. It then backs up data from all five services, recreates the cluster and checks that users can read the restored data.

After `success`, `deploy` publishes the report to GitHub Pages. In parallel, `publish` pushes all seven images to GitHub Container Registry (GHCR) under the same commit tag. A rerun skips images already published under that tag.

The cluster jobs and `publish` reuse a [composite action](https://github.com/Bending-Forks/gotion/blob/main/.github/actions/image/action.yml) and a layer cache per image. **Installation and publication build the same commit separately.** CI does not compare their digests. Only `publish` and `release` can write packages, both on `main`. Administrators decide when to [upgrade](#installation-and-upgrades).

### Dependencies and automation

`npm ci` installs the versions in `package-lock.json` and rejects inconsistent manifests. Go resolves requirements across the workspace and verifies downloads against `go.sum` and `go.work.sum`. For container bases, only a digest fixes the exact image because publishers can move tags.

[Renovate](https://github.com/Bending-Forks/gotion/blob/main/renovate.json) groups routine non-major updates weekly, refreshes the npm lockfile and handles Dependabot alerts separately. Major updates require dashboard approval before a pull request opens. Editing's native Kafka binding keeps Node.js on 24.

Dependency Review checks license compatibility with AGPL-3.0. Unknown licenses on third-party Go and npm dependencies require investigation and an explicit exception or removal. CodeQL runs independently of `success`. Push protection can block recognised secrets.

Two workflows report on development independently of `success`.

- [`coverage.yml`](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/coverage.yml) runs on `main` and on changes to [coverage measurement](#test-coverage). It reports coverage after passing suites, test results even on failure, and client bundle size. Forks without the Codecov secret skip uploads.
- [`notion.yml`](https://github.com/Bending-Forks/gotion/blob/main/.github/workflows/notion.yml) labels pull requests and links them to tasks named in their descriptions. It records reviews, CI results and time to merge. Merging closes a linked task when no related pull request remains open.

## SemVer and releases

A commit tag selects a complete installation. Semantic versions describe changes to each service, gateway and web client independently. Editing and the client still upgrade together because they share the document protocol and block schema.

After all images reach GHCR, [`release.mjs`](https://github.com/Bending-Forks/gotion/blob/main/.github/scripts/release.mjs) examines commits since each component's last release, considering its directory, shared packages of its language and common build inputs. A `fix(deps)` change to `package-lock.json` can release both Editing and the web client. A report change alone produces no semantic version.

| Highest-impact change since the previous release | Version change |
|---|---|
| Breaking change marked with `!` or a `BREAKING CHANGE` footer | Major, or minor while the major version is zero |
| `feat` | Minor |
| `fix` or `perf` | Patch |
| Only routine maintenance, documentation, tests or refactoring | No release |

The first qualifying release is `0.1.0`. For example, a feature after `account/v0.1.0` produces `account/v0.2.0` and adds `0.2.0` to the Account image in GHCR. The GitHub Release contains the changelog grouped by breaking changes, features and fixes.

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

The installer uses the full commit ID of its checkout as the tag for all seven images. This keeps an older checkout paired with its own code as `main` advances. Publication can still be in progress, so the installer checks that GHCR has all seven images before changing the cluster. It can reuse the nearest complete publication only across changes to the report, the root README or the root `.claude/` instructions. Otherwise it stops so an older image cannot run against new manifests or migrations. Without Git metadata or the Git executable, it uses the tag in `kustomization.yaml`. An explicit `--tag` overrides the selection.

The installer downloads missing kind and kubectl binaries and verifies their checksums. It creates the cluster, generates credentials and a self-signed TLS certificate, installs Traefik and applies the manifests with one commit tag for all seven images. Each service migrates its database on startup. The installer waits for HTTPS, signs in the initial administrator and checks for an Admin role in the workspace directory. QA-08 gives this sequence 600 s. [Continuous Delivery](#continuous-delivery) describes how we check it before publication.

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
