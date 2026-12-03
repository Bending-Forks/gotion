## Quality Attributes

Non-functional requirements, expressed as six-part scenarios (*source, stimulus,
artifact, environment, response, response measure*). Each scenario is testable:
the response measure is the acceptance criterion.

The reference deployment for every scenario is a **single self-hosted node with
4 vCPU and 8 GB RAM**, serving a workspace of **50 members, 10 000 pages and
1 000 000 blocks**, unless a scenario states otherwise.

<!-- TODO reference deployment: these figures are a placeholder. Before delivery, replace them
with the specifications of the machines the system was actually tested on, then update the
response measures that depend on them, the Benchmark in DevOps and the SLOs in Monitoring. -->

#### Performance

**QA-01 — Editor input latency** *(constrains US-06, US-07)*

| Part | Value |
|---|---|
| Source | User typing in the editor |
| Stimulus | Inserts a character into a block |
| Artifact | Editor client and block persistence path |
| Environment | Normal operation, page containing 500 blocks |
| Response | Character is rendered locally and durably persisted |
| Response measure | Local render ≤ 50 ms (p95); server acknowledgement ≤ 500 ms (p95) |

**QA-02 — Real-time propagation latency** *(constrains US-08)*

| Part | Value |
|---|---|
| Source | Remote collaborator |
| Stimulus | Edits a block on a page open in other clients |
| Artifact | Synchronization channel |
| Environment | Normal operation, 5 concurrent editors on the same page |
| Response | Change is applied and rendered in every other connected client |
| Response measure | ≤ 300 ms (p95), ≤ 1 s (p99) from acknowledgement to remote render |

**QA-03 — Page open time** *(constrains US-04)*

| Part | Value |
|---|---|
| Source | User |
| Stimulus | Opens a page from the sidebar |
| Artifact | Page loading and rendering path |
| Environment | Cold client cache, page containing 500 blocks |
| Response | Page is rendered and accepts input |
| Response measure | Interactive within 1.5 s (p95) |

#### Availability

**QA-04 — Editing crash without data loss** *(constrains US-04, US-06, US-08)*

| Part | Value |
|---|---|
| Source | Infrastructure fault |
| Stimulus | An instance of the Editing service terminates abnormally while collaborators are editing a page |
| Artifact | Editing service and the store of acknowledged edits |
| Environment | Normal operation, edits in flight |
| Response | The instance is restarted; the clients reconnect and resynchronize the page; every acknowledged edit survives |
| Response measure | Zero loss of acknowledged edits; Editing accepts edits again within 60 s |

#### Data Consistency

**QA-05 — Concurrent edit convergence** *(constrains US-08)*

| Part | Value |
|---|---|
| Source | Multiple collaborators |
| Stimulus | 10 users edit the same block simultaneously, dividing it and joining it to the block before as well |
| Artifact | Synchronization engine |
| Environment | Normal operation, client-server round-trip up to 500 ms |
| Response | All replicas converge to an identical document state; no acknowledged edit is silently discarded: each one keeps its effect, unless a concurrent edit deleted its block, or joined the block it updates, or replaced the same block content, where the update with the greater identity wins, or moved the same block, where the move with the greater identity wins, or set the same style on the same characters, applying or removing it or linking them to another URL, where the mark with the greater identity wins; an edit of the text or the styles of a joined block keeps its effect where that text is shown ([CRDT package](implementation.html#crdt-package)) |
| Response measure | 100 % convergence within 2 s of the last edit and 100 % of the acknowledged edits kept, verified by an automated test over 1 000 randomized operation interleavings and by deterministic tests of edits concurrent with dividing and joining blocks |

#### Security

**QA-06 — Unauthorized page access** *(constrains US-03)*

| Part | Value |
|---|---|
| Source | Authenticated user who is not a member of the workspace, or a Viewer of it |
| Stimulus | Requests a page directly by identifier, or submits a change to it, bypassing the UI |
| Artifact | Authorization layer |
| Environment | Normal operation |
| Response | The request is denied |
| Response measure | 100 % of such requests denied; for a non-member, responses for "forbidden" and "non-existent" are indistinguishable, leaking no title or metadata; a member who is removed or made a Viewer is denied within 5 s (p99) of the change in Membership |

<!-- TODO ADR-03: the 5 s bound is a placeholder. Measure the lag of the events of Membership on the reference deployment, including the polling interval of its outbox (ADR-05), and set the bound from it. -->

**QA-07 — Brute-force login** *(constrains US-01)*

| Part | Value |
|---|---|
| Source | Attacker |
| Stimulus | Attempts repeated logins against one account, guessing its password |
| Artifact | Authentication subsystem |
| Environment | Normal operation |
| Response | Repeated failed attempts are throttled |
| Response measure | More than 5 failed attempts per account per 15 minutes triggers rate limiting |

#### Deployability

**QA-08 — Fresh self-hosted installation**

| Part | Value |
|---|---|
| Source | System administrator |
| Stimulus | Deploys Gotion on a clean Linux host |
| Artifact | The whole system |
| Environment | No pre-existing dependencies beyond a container runtime |
| Response | A running instance with an initial administrator account |
| Response measure | Reachable within 10 minutes using one documented command; schema migrations run automatically, with no manual database step |

#### Modifiability

**QA-09 — Adding a block type** *(constrains US-07)*

| Part | Value |
|---|---|
| Source | Developer |
| Stimulus | Adds a new block type, for example a table |
| Artifact | Block model, editor, renderer |
| Environment | Development time |
| Response | The type is available end to end: creation, persistence, rendering |
| Response measure | Changes confined to the definition and the rendering of the new type; no change to real-time synchronization or to the persistence schema |

#### Accessibility

**QA-10 — Keyboard-only and assistive-technology editing** *(constrains US-06, US-07)*

| Part | Value |
|---|---|
| Source | User relying on a keyboard or a screen reader |
| Stimulus | Creates, reorders, nests, and deletes blocks without a pointing device |
| Artifact | Editor user interface |
| Environment | Normal operation, screen reader active |
| Response | Every block operation is reachable and announced |
| Response measure | 100 % of block operations keyboard-accessible; editor and navigation conform to WCAG 2.1 level AA |

<!-- TODO QA-10: to be reviewed. With BlockNote (see "Editing client" in the Implementation
chapter) the editor nests blocks with Tab and Shift+Tab and offers moveBlocksUp and
moveBlocksDown, but claims no WCAG conformance. Decide whether to keep the full measure, adding
the missing shortcuts and checking them with axe-core and a keyboard-only test, or to narrow it
to the block operations of the editor. -->

#### Out of scope for now

| Scenario | Reason |
|---|---|
| **Search response time** | Search left the scope together with the search story. |
| **Editing during network interruption** (offline editing, reconciled on reconnect) | Not covered: editing a page requires a connection to the server. |
