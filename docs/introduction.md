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

## Course guides

Gotion is the joint project of two courses. Each guide lists, in reading order, the sections that matter for one of them.

### Software Architecture and Platforms

| Topic | Sections |
|---|---|
| Requirements | [Use cases](analysis.html#use-cases) from the [business requirements](analysis.html#business-requirements) · [Functional requirements](analysis.html#functional-requirements) as user stories · [Quality Attributes](analysis.html#quality-attributes) as six-part scenarios |
| Domain-Driven Design | [Event Storming](analysis.html#event-storming) · [Subdomains](analysis.html#subdomains) · [Ubiquitous language](analysis.html#ubiquitous-language) · [Bounded contexts](design.html#bounded-contexts) and [context map](design.html#context-map) · [Tactical Design](design.html#tactical-design) and the [rules across aggregates](design.html#rules-across-aggregates) |
| Architecture | [Components and Connectors](design.html#components-and-connectors) · [Hexagonal Architecture](design.html#hexagonal-architecture) · [Microservices](design.html#microservices), with [API composition](design.html#api-composition), [state and scaling](design.html#state-and-scaling) and [contracts](design.html#contracts) · [Patterns](design.html#patterns) · [Architecture Decision Records](design.html#architecture-decision-records) |
| Quality evaluation | [Testing](implementation.html#testing), from unit tests to [acceptance scenarios](implementation.html#acceptance-scenarios) and the [chaos test of Editing](implementation.html#chaos-test-of-editing) · [Fitness functions](devops.html#quality-assurance) · [Monitoring](implementation.html#monitoring) with SLIs, SLOs and error budgets · [Experiments](implementation.html#experiments) · [Benchmark](devops.html#benchmark) |
| Deployment | [Containerization](devops.html#containerization) · [Kubernetes](devops.html#kubernetes) |
| Results | [Demo](demo.html) · [Benchmark findings](conclusions.html#benchmark-findings) · [Future works](conclusions.html#future-works) |

### Software Process Engineering

| Topic | Sections |
|---|---|
| Domain model | [Event Storming](analysis.html#event-storming) · [Ubiquitous language](analysis.html#ubiquitous-language) · [Bounded contexts](design.html#bounded-contexts) and [context map](design.html#context-map) · [Tactical Design](design.html#tactical-design), with UML diagrams of the aggregates · [Hexagonal Architecture](design.html#hexagonal-architecture) |
| Repository and Git workflow | [Project Structure](devops.html#project-structure) · [VCS & Repo](devops.html#vcs--repo): trunk-based development, signed commits, Conventional Commits, protected `main`, rebase and fast-forward merges |
| Quality assurance | [Quality Assurance](devops.html#quality-assurance) · [Test coverage](devops.html#test-coverage) · [Testing](implementation.html#testing), with integration tests on PostgreSQL and Kafka started by Compose · [Contract tests](implementation.html#contract-tests) |
| CI/CD and releases | [Pipeline design](devops.html#pipeline-design) · [Continuous Integration](devops.html#continuous-integration) · [Continuous Delivery](devops.html#continuous-delivery) · [Dependencies and automation](devops.html#dependencies-and-automation) · [SemVer and releases](devops.html#semver-and-releases) |
| Deployment | [Containerization](devops.html#containerization) · [Kubernetes](devops.html#kubernetes) · [Installation and upgrades](devops.html#installation-and-upgrades) |
| Multiplatform | [Multiplatform](implementation.html#multiplatform) · [ADR-04](design.html#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go) · [Contracts](design.html#contracts) between Go and Node.js · the [CRDT package](implementation.html#crdt-package) shared by the client and Editing |
| License | [BR-06](analysis.html#business-requirements): AGPL-3.0-or-later |
