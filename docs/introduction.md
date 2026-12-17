---
title: Introduction
icon: book-open
nav_order: 1
---

## Team

| Name | Institutional email | GitHub |
|---|---|---|
| Elvis Perlika | [elvis.perlika@studio.unibo.it](mailto:elvis.perlika@studio.unibo.it) | [@elvisperlika](https://github.com/elvisperlika) |
| Giosuè Giocondo Mainardi | [giosue.mainardi@studio.unibo.it](mailto:giosue.mainardi@studio.unibo.it) | [@g-mainardi](https://github.com/g-mainardi) |

## Scenario

Gotion is a self-hosted workspace for notes and documentation. Content is organized into pages of nested blocks, with real-time editing, comments, and workspace roles.

Many small teams keep specifications, meeting notes, and internal procedures in hosted tools such as Notion. This content becomes the organization’s memory, but remains on infrastructure the team does not control. Internal policies, data-protection obligations, or funding terms may prevent some teams from using such services.

Common alternatives sacrifice useful features. Shared `.docx` files lack structure and reliable collaborative editing, while traditional wikis lack the block-based editor users already know.

Gotion is a B2B product. Its scope comes from interviews with target customers: small teams that already run their documentation on Notion, asked what they keep there and what they would need before moving it in-house.

Gotion runs on infrastructure controlled by the organization. Its microservice architecture separates core functions into independent services, making the system easier to deploy, maintain, and scale.

## Deliverables

| Deliverable | Description | Resources |
|---|---|---|
| **Working prototype** | Web client, API gateway, five domain services and shared libraries. | [Source code](https://github.com/Bending-Forks/gotion) · [Build and test](https://github.com/Bending-Forks/gotion/blob/main/CONTRIBUTING.md#build-and-test) |
| **Report** | Requirements, architecture decisions, implementation and delivery process. | [GitHub Pages](https://bending-forks.github.io/gotion/) |
| **Container images** | GitHub Container Registry hosts all seven images as `ghcr.io/bending-forks/gotion/<name>:1.0.0`. Replace `<name>` with `web`, `gateway`, `account`, `membership`, `editing`, `discussion` or `notification`. | [Releases](https://github.com/Bending-Forks/gotion/releases) |
| **Deployment** | Kubernetes manifests, a one-command installer for kind and a Docker Compose setup. | [Deployment guide](https://github.com/Bending-Forks/gotion/blob/main/deploy/README.md) |
| **Evaluation** | Workload, environment, commands and measurements from the reference deployment. | [Load generator](https://github.com/Bending-Forks/gotion/tree/main/tests/load) · [Raw results](https://github.com/Bending-Forks/gotion/tree/main/tests/load/results) · [Benchmark](devops.html#benchmark) |

Run `deploy/kubernetes/install.sh` from the repository root to install the version that matches your checkout. To reproduce release 1.0.0, check out the [commit shared by all seven releases](https://github.com/Bending-Forks/gotion/commit/276f9cc7033a92f65e58009640e59f3991252da1) and run `deploy/kubernetes/install.sh --tag 1.0.0`.
