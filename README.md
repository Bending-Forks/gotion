<p align="center"><img src="client/web/public/gotion.png" alt="Gotion" width="128" height="128"></p>

<h1 align="center">gotion</h1>

<p align="center">
  <a href="https://github.com/Bending-Forks/gotion/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/Bending-Forks/gotion/actions/workflows/ci.yml/badge.svg?branch=main&amp;event=push" alt="CI/CD"></a>
  <a href="https://codecov.io/gh/Bending-Forks/gotion"><img src="https://codecov.io/gh/Bending-Forks/gotion/branch/main/graph/badge.svg" alt="Coverage"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-017395" alt="License: AGPL-3.0-or-later"></a>
  <a href="https://bending-forks.github.io/gotion/"><img src="https://img.shields.io/badge/report-GitHub%20Pages-blue" alt="Report"></a>
</p>
<p align="center">
  <a href="https://github.com/Bending-Forks/gotion/releases?q=account"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=account%20*" alt="account release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=membership"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=membership%20*" alt="membership release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=editing"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=editing%20*" alt="editing release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=discussion"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=discussion%20*" alt="discussion release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=notification"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=notification%20*" alt="notification release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=gateway"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=gateway%20*" alt="gateway release"></a>
  <a href="https://github.com/Bending-Forks/gotion/releases?q=web"><img src="https://img.shields.io/github/v/release/Bending-Forks/gotion?display_name=release&amp;filter=web%20*" alt="web release"></a>
</p>

<p align="center">🗒️ Self hosted Notion clone.</p>

![Two collaborators in a sample Gotion workspace discuss a survey plan in the margin beside a list of field observations.](docs/assets/editor.png)


Gotion is a self-hosted workspace for notes and documentation, for teams that want their pages on infrastructure they control: pages of nested blocks that several people edit together in real time, with comments, mentions, invitations and roles in each workspace. The [report](https://bending-forks.github.io/gotion/) explains its requirements, design and development process.

| Invite a teammate | Edit the same line together |
| :---: | :---: |
| [![Alice invites Bob as an Editor and he joins her on the sprint page.](docs/assets/videos/invite.gif)](docs/assets/videos/invite.mp4) | [![Alice and Bob edit the same line and both see the merged sentence.](docs/assets/videos/concurrent.gif)](docs/assets/videos/concurrent.mp4) |
| **Recover after an Editing crash** | **Deliver a mention after a Kafka outage** |
| [![Two editors reconnect and continue writing after Editing restarts.](docs/assets/videos/editing-crash.gif)](docs/assets/videos/editing-crash.mp4) | [![Alice mentions Bob during an outage and he receives the notification when Kafka resumes.](docs/assets/videos/kafka.gif)](docs/assets/videos/kafka.mp4) |

[Watch all eight demos](https://bending-forks.github.io/gotion/demo.html)

## How it works

Gotion is a set of microservices, one for each bounded context, each with a PostgreSQL database of its own:

| Service | Runtime | What it does |
| --- | --- | --- |
| Account | Go | Users, sign-in, profiles and workspaces |
| Membership | Go | Members, roles and invitations |
| Editing | Node.js (TypeScript) | Pages, their blocks and the real-time editing session of each page |
| Discussion | Go | Comment threads on pages and blocks |
| Notification | Go | In-app notifications of invitations and mentions |

The React web client talks only to the API gateway, written in Go, which checks the sign-in token of every request, forwards the requests to the services and sends the WebSocket of each open page to the instance of Editing that holds it. The client and Editing merge concurrent edits with the same CRDT package, and Editing acknowledges an edit once it is in a durable log. The services keep each other up to date with domain events on Apache Kafka. On Kubernetes, Editing runs as two replicas that share the pages between them.

## Requirements

Gotion can be hosted only on Linux or macOS, on x86-64 or ARM64, with:

- Docker, running and usable by your user: Docker Engine on Linux, Docker Desktop or another Docker engine on macOS;
- Bash 4 or later: macOS ships Bash 3.2, so install a newer one with Homebrew (`brew install bash`): the scripts run the first `bash` in `PATH`.

The installer downloads `kind` and `kubectl` when they are missing, and runs `curl` and `openssl` in a container when the host lacks them. The [benchmarks](https://bending-forks.github.io/gotion/devops.html#benchmark) of the report ran on a Linux laptop with 16 GB of RAM.

## Run Gotion

One command, from a clone of the repository, creates a single-node Kubernetes cluster with kind, installs on it the images published for the commit you checked out and creates an administrator account:

```sh
git clone https://github.com/Bending-Forks/gotion.git
cd gotion
deploy/kubernetes/install.sh
```

Gotion then answers at <https://localhost>, with a self-signed certificate: sign in as `admin@gotion.local`. [`deploy/README.md`](deploy/README.md) says how to read the password of the administrator, and covers the options of the installer, upgrades, backups, monitoring, the manifests on a cluster of your own and the whole system on one host with Docker Compose.

## Contributing

[`CONTRIBUTING.md`](CONTRIBUTING.md) says how to set up a checkout, build and test the code, run what the services need during development and preview the report.

## License

Gotion is free software under the GNU Affero General Public License, version 3 or any later version (`AGPL-3.0-or-later`): see [`LICENSE`](LICENSE).
