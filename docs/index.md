---
title: Gotion
---

*An open-source, self-hosted workspace for collaborative documentation.*

Gotion lets small teams edit pages together in real time and keep their documents on their own infrastructure. Teams can organize meeting notes and specifications into nested pages and attach comments to individual blocks.

This report follows Gotion from interviews with teams that use Notion to the deployment and evaluation of a working prototype. It explains how we used Domain-Driven Design to define service boundaries, how the microservices exchange events and how we built a conflict-free replicated data type (CRDT) to merge concurrent edits.

![Two collaborators in a sample Gotion workspace discuss a survey plan in the margin beside a list of field observations.]({{ '/assets/editor.png' | relative_url }} "Collaborative editor")

## Project

| Field | Details |
|---|---|
| **Authors** | Elvis Perlika and Giosue Giocondo Mainardi |
| **University** | University of Bologna |
| **Courses** | Software Architecture and Platforms (SAP) and Software Process Engineering (SPE) |
| **Repository** | [Bending-Forks/gotion](https://github.com/Bending-Forks/gotion) |
| **License** | [AGPL-3.0-or-later](https://github.com/Bending-Forks/gotion/blob/main/LICENSE) |

## Reading guide

- [**Introduction**](introduction.html) introduces the team, explains why small organizations want to host their own documentation, links to the [deliverables](introduction.html#deliverables) and gives each course a [guide](introduction.html#course-guides) to the sections that matter for it.
- [**Analysis**](analysis.html) connects business goals to user stories, quality attributes and the Event Storming workshop.
- [**Design**](design.html) describes the domain model, service boundaries and the decisions behind the architecture.
- [**Implementation**](implementation.html) explains how the services and editor work, how we test them and what we learned from experiments.
- [**DevOps**](devops.html) follows a change from pull request to deployment and reports benchmark results.
- [**Conclusions**](conclusions.html) summarizes what the benchmark showed, where the prototype fell short and what we would change next.
- [**Demo**](demo.html) shows how people work together and what happens when access changes or a service fails.

<section class="indexes" aria-labelledby="indexes">
  <h2 id="indexes">Indexes</h2>
  <details data-kind="figure"><summary>Figures</summary></details>
  <details data-kind="table"><summary>Tables</summary></details>
  <details data-kind="listing"><summary>Code listings and Gherkin scenarios</summary></details>
  <details data-kind="adr"><summary>Architecture Decision Records</summary></details>
  <p role="status"></p>
</section>
