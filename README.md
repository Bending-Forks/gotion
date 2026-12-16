<p align="center"><img src="client/web/public/gotion.png" alt="Gotion" width="128" height="128"></p>

<h1 align="center">gotion</h1>

<p align="center">
  <a href="https://github.com/Bending-Forks/gotion/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/Bending-Forks/gotion/actions/workflows/ci.yml/badge.svg?branch=main&amp;event=push" alt="CI/CD"></a>
  <a href="https://codecov.io/gh/Bending-Forks/gotion"><img src="https://codecov.io/gh/Bending-Forks/gotion/branch/main/graph/badge.svg" alt="Coverage"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-017395" alt="License: AGPL-3.0-or-later"></a>
  <a href="https://bending-forks.github.io/gotion/"><img src="https://img.shields.io/badge/report-GitHub%20Pages-blue" alt="Report"></a>
</p>

<p align="center">🗒️ Self hosted Notion clone.</p>

![Two collaborators in a sample Gotion workspace discuss a survey plan in the margin beside a list of field observations.](docs/assets/editor.png)

## Run the report locally

The report is a plain [Jekyll](https://jekyllrb.com/) site with no Gemfile and no plugins, so only Ruby and the `jekyll` gem are needed:

```sh
gem install jekyll
jekyll serve --source docs --livereload
```

Then open <http://127.0.0.1:4000/gotion/>. The `/gotion` path comes from `baseurl` in `docs/_config.yml`, the same path GitHub Pages serves it under.

## Build and test

The services need Go 1.26 or later and Node.js 24, from 24.15. From the root of the repository:

```sh
npm install
go vet $(go list -m -f '{{.Dir}}/...')
go build $(go list -m -f '{{.Dir}}/...')
go test -race $(go list -m -f '{{.Dir}}/...')
npm run build -w services/editing -w packages/crdt
npm test -w services/editing -w packages/crdt
```

`go.work` joins the Go modules into one workspace, but `./...` from the root does not reach into them, hence the list of modules; for a single one, use its path, as in `go test ./services/account/...`. The race detector of `-race`, which the CI runs too, needs a C compiler. Editing and the CRDT package run their TypeScript sources directly on Node.js, so `npm run build` only checks their types.

## Container images

Every service, the gateway and the client has an image of its own, built from the root of the repository: a Go service needs the chassis through `go.work`, Editing and the client their npm workspaces. The Go services share `services/go.Dockerfile`, which takes the service as a build argument; Editing and the client have their own `Dockerfile`:

```sh
docker build -f services/go.Dockerfile --build-arg SERVICE=account -t gotion/account .
docker build -f services/editing/Dockerfile -t gotion/editing .
docker build -f client/web/Dockerfile -t gotion/web .
```

Each image runs as a user other than root. Editing and the Go services listen on `PORT`, 8080 by default, and the client on 8080, fixed in `client/web/nginx.conf`. Nothing about the environment is inside: the configuration arrives as environment variables when the container starts, and [`deploy/compose/compose.yaml`](deploy/compose/compose.yaml) sets those each service needs. One of them depends on where the client runs: the gateway takes a WebSocket only from `PUBLIC_ORIGIN`, the origin the client is served from, `http://localhost:5173` behind the dev server of the client. On every push to `main` the CI publishes all the images to GitHub Container Registry, tagged with the commit: `ghcr.io/bending-forks/gotion/<name>:<commit>`, with the name of the folder (`account`, …, `gateway`, `web`). A release adds its version to the image, `ghcr.io/bending-forks/gotion/<name>:<version>`, and the GitHub Release `<name>/v<version>` holds its changelog (*SemVer and releases* in the DevOps chapter of the report).

## Development environment

`compose.yaml` starts what the services run against during development and in the integration tests: Kafka in KRaft mode, with a topic for each upstream context (`account`, `membership`, `editing`, `discussion`), and one PostgreSQL server per service. The services themselves are not in it: [`deploy/README.md`](deploy/README.md) says how to run them. From the root of the repository, with Docker Compose:

```sh
docker compose up -d
docker compose wait kafka-topics  # returns once the topics exist
```

| | From the host | From a container of the Compose |
| --- | --- | --- |
| Kafka | `localhost:9094` | `kafka:9092` |
| Account | `postgres://account:account@localhost:5433/account` | `account-db:5432` |
| Membership | `postgres://membership:membership@localhost:5434/membership` | `membership-db:5432` |
| Editing | `postgres://editing:editing@localhost:5435/editing` | `editing-db:5432` |
| Discussion | `postgres://discussion:discussion@localhost:5436/discussion` | `discussion-db:5432` |
| Notification | `postgres://notification:notification@localhost:5437/notification` | `notification-db:5432` |

Each user owns its server, so the integration tests create and drop their own databases there, and their own topics on Kafka; each one is skipped without the variable it needs, `TEST_DATABASE_URL` or `TEST_KAFKA_BROKERS`. As in the CI, the Go modules take the server of Account and Editing its own:

```sh
TEST_DATABASE_URL=postgres://account:account@localhost:5433/account TEST_KAFKA_BROKERS=localhost:9094 go test $(go list -m -f '{{.Dir}}/...')
TEST_DATABASE_URL=postgres://editing:editing@localhost:5435/editing TEST_KAFKA_BROKERS=localhost:9094 npm test -w services/editing
```

The ports listen only on 127.0.0.1 and each password equals the user name, so use this setup only on a development machine. `docker compose down` stops the containers and keeps the data in named volumes; `docker compose down -v` deletes the data too. The project is named `gotion`, so every checkout and worktree shares one instance: start it from any of them, and keep in mind that `down -v` empties it for all. To run a second instance beside it, give that one a name and a port prefix of its own: `COMPOSE_PROJECT_NAME=gotion-<task> GOTION_PORT_PREFIX=1 docker compose up -d` puts a 1 in front of every port on the host (15433, 19094), and the same variables stop it.

`scripts/coverage.sh` runs all the tests of every module under coverage, as the `coverage.yml` workflow does on `main`, against `account-db`, `editing-db` and `kafka`, on the instance of `GOTION_PORT_PREFIX` if set. It prints the total of each module and writes its reports into `coverage/<module>/`, where `go tool cover -html=coverage/<module>/coverage.out` shows a Go module line by line.

On rootless Podman, a Compose that goes through the Podman socket does not work yet: its containers inherit `oom_score_adj` 200 from `podman.service`, every `exec` into them fails, healthchecks included, and Kafka never becomes healthy.

Errors can go to Sentry while you develop, and only then. Given a DSN, the Go services and Editing report their error logs and uncaught errors, and the client started by `npm run dev -w client/web` reports the failures its pages show; without one nothing is sent, and no file of the repository holds one. Each runtime has its project on Sentry, `gotion-go`, `gotion-editing` and `gotion-web`, whose DSN is in *Project Settings > Client Keys*, or printed by `sentry dsn list <org>/<project>` with the Sentry CLI. For the whole system in Compose, put `SENTRY_DSN_GO=` and `SENTRY_DSN_EDITING=` into the `.env` that `deploy/compose/secrets.sh` writes; for a service started on the host, set `SENTRY_DSN`; for the client, write `VITE_SENTRY_DSN=` into `client/web/.env.development.local`, which git ignores.

## Run the whole system

[`deploy/README.md`](deploy/README.md) says how to run the system: with the one-command Kubernetes installation (`deploy/kubernetes/install.sh`) on a single-node kind cluster, with the Kubernetes manifests on an existing cluster, or with Docker Compose on one host next to the development environment.

## License

Gotion is free software under the GNU Affero General Public License, version 3 or any later version (`AGPL-3.0-or-later`): see [`LICENSE`](LICENSE).

## Contributing

Run `npm install` once after cloning: it installs the dependencies of the npm workspaces and the git hooks (through [husky](https://typicode.github.io/husky/)) that check every commit title against [Conventional Commits](https://www.conventionalcommits.org/) and refuse to delete a remote branch with open pull requests into or out of it.

Development here is agentic, with Claude Code, Codex or agy: the Git workflow they follow, with the branches and worktrees, the signed commits, the pull requests and the merges, is [Git workflow](CLAUDE.md#git-workflow) in `CLAUDE.md`.

With Claude Code, the project settings (`.claude/settings.json`) turn on two plugins. Install Superpowers once for your user and disable it there, so that it runs in every checkout and worktree of Gotion and nowhere else:

```sh
claude plugin install superpowers@claude-plugins-official
claude plugin disable superpowers@claude-plugins-official --scope user
```

An install with `--scope project` is bound to the path of one folder, so it stops working when the worktree moves and never reaches the others. The `humanizer` plugin comes from its own marketplace: Claude Code offers to install it when you trust the folder, or install it for your user with `claude plugin marketplace add blader/humanizer && claude plugin install humanizer@humanizer`.

Codex and agy read [`AGENTS.md`](AGENTS.md), which sends them to `CLAUDE.md` and to the rules of the paths they touch, and find the skills through the links in `.agents/skills/`. For the `task-batch` skill, Codex needs `request_user_input` outside Plan mode and the network in its sandbox: its prerequisites, in `.claude/skills/task-batch/SKILL.md`, say how to turn them on.

The agent sessions take their private variables, such as the Notion token and user that the `task-batch` skill needs, from `.agents/local.env` in the main checkout, which git ignores: copy `.agents/local.env.example` there and fill it in. A hook in `.claude/settings.json` loads it at the start of every Claude Code session in the checkout or in one of its worktrees, and nowhere else. Codex and agy have no such hook: start them from a shell that loaded the file, with `set -a; . <main checkout>/.agents/local.env; set +a`.
