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
| **Deployment** | Containerized deployment with Docker Compose and Kubernetes, including installation, upgrades and backups. | [Deployment guide](https://github.com/Bending-Forks/gotion/blob/main/deploy/README.md) |
| **Evaluation** | Load generation, performance benchmarks and experimental validation of quality attributes. | [Load generator](https://github.com/Bending-Forks/gotion/tree/main/tests/load) · [Benchmarks](devops.html#benchmark) |
