## Patterns

| Pattern | Application | Details |
|---|---|---|
| Decompose by subdomain | One service owns each model (QA-04, QA-08, QA-09). | [Decomposition](#decomposition) |
| Database per Service | Services migrate their own schemas (QA-08, QA-09). | [Repository view](#components-and-connectors) |
| Aggregate | Each root protects its invariants in one transaction. | [Tactical Design](#tactical-design) |
| Domain Event | Producers announce changes without knowing subscribers. | [Event-based view](#components-and-connectors), [Contracts](#contracts) |
| Event Sourcing | Editing commits operations before acknowledging them (QA-01, QA-04). | [ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) |
| Transactional Outbox | Go publishers commit events with state changes, including revocations (QA-06). | [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) |
| Polling Publisher | Polling drains the outbox after outages without a CDC connector. | [Event delivery](#event-delivery), [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) |
| CQRS | Local grants avoid a Membership call before ack (QA-01). Misses can require a [query](#dependencies-at-run-time). | [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) |
| API Composition | The gateway joins workspace data in one client request. | [API Composition](#api-composition) |
| Messaging | Kafka lets publishers proceed while consumers are offline. | [Event-based view](#components-and-connectors), [Event delivery](#event-delivery) |
| Remote Procedure Invocation | Callers check another service's data before acting. | [Dependencies at run time](#dependencies-at-run-time) |
| Circuit Breaker | Open circuits refuse calls quickly. Failed checks deny access (QA-06). | [Dependencies at run time](#dependencies-at-run-time) |
| Idempotent Consumer | Redelivery leaves state unchanged. | [Contracts](#contracts) |
| API Gateway | The gateway authenticates protected requests and upgrades and routes page sessions. | [Components and Connectors](#components-and-connectors), [State and scaling](#state-and-scaling), [ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) |
| Access Token | Account signs a JWT cookie without roles. Role changes need no new token (QA-06). | [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership), [ADR-09](#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie) |
| Consumer-driven contract test | CI checks recorded interactions across both runtimes (ADR-04). | [Contracts](#contracts), [Contract tests](implementation.html#contract-tests) |
| Microservice Chassis | Go services share a module. Editing uses Fastify plugins. | [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries) |
| Externalized Configuration | Compose and Kubernetes inject settings without rebuilding images (QA-08). | [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries) |
| Server-side discovery | Kubernetes provides stable names. The gateway selects each page's WebSocket replica. | [State and scaling](#state-and-scaling) |
| Service per container | Each service has its own image and can restart independently (ADR-04). | [Deployment](devops.html#deployment) |
| Service deployment platform | Kubernetes manages replicas and restarts failed containers (QA-04). | [Deployment](devops.html#deployment) |
| Health Check API | Readiness controls routing. Liveness detects stuck instances (QA-04). | [Observability](#observability) |
| Application Metrics | Client and service metrics cover QA-01 to QA-04, QA-06 and QA-07. QA-02 and QA-04 use estimates. | [Observability](#observability) |
| Exception Tracking | Developers can enable Sentry. Go logs may arrive without stack traces. Installations omit the DSN (BR-01). | [Observability](#observability) |

### Observability

**Health Check API.** Kubernetes restarts a container after repeated `/health/live` failures. Liveness ignores dependencies because restarting a service cannot restore its database. Kubernetes routes traffic to ready pods. At `/health/ready`, domain services check PostgreSQL. The gateway has no database and probes no dependencies.

[Editing](implementation.html#editing-service) also requires Kafka and completed startup replay because page repairs can publish events directly. Go publishers queue events in [outboxes](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) during broker outages. Probes exclude [downstream services](#dependencies-at-run-time) to keep unrelated requests working.

**Application Metrics.** Adapters expose HTTP counts, status codes and durations on `/metrics`, keeping Prometheus outside the domain. We also measure these [quality attribute scenarios](analysis.html#quality-attributes).

| Scenario | What we measure |
|---|---|
| QA-01 | From `beforeinput` to local paint and to the acknowledgement (ack) of the character's last operation |
| QA-02 | From receiving a live edit to paint, plus the receiving browser's last round trip |
| QA-03 | From navigation to accepting input |
| QA-04 | Startup and replay in Editing. [Recovery](implementation.html#chaos-test-of-editing) runs from the crash until every affected editor gets an ack for a new edit after rejoining. |
| QA-06 | Role propagation in Editing and [time to refusal or disconnection](implementation.html#membership-event-lag-to-editings-role-copy) |
| QA-07 | Failed and throttled sign-ins in Account |

[Editing acknowledges](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) a committed edit before relaying it. QA-01 includes the ack's return trip. For QA-02 the receiver estimates network delay using the join round trip until it has timed a submit-to-ack round trip. This avoids comparing clocks but can miss changes in delay.

[Monitoring](implementation.html#monitoring) tracks outbox backlog and the age of the oldest pending event to detect stalled publishers.

Services write JSON logs to stdout. No scenario requires log aggregation, distributed tracing or audit logging. Developers can enable hosted Sentry for exception tracking with test data. Self-hosted installations ship without a Sentry DSN to keep data in-house (BR-01).

### Event delivery

**Transactional Outbox and Polling Publisher.** Account, Membership and Discussion commit outgoing events with their state. A publisher forwards them to Kafka in aggregate order. A crash after Kafka acknowledges a send can cause a duplicate, which [consumers](#contracts) recognise by event ID. [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) explains the trade-off between durability and latency.

Editing publishes directly. If it stops before Kafka acknowledges Block Deleted, Discussion can retain an orphan thread. Replay can recover a pending sub-page deletion because Editing keeps the relevant operation out of snapshots until deletion finishes. It does not republish Block Deleted. [Editing service](implementation.html#editing-service) describes both paths.

**Cascades without a saga.** Workspace Deleted triggers two independent policies. Membership removes the membership and Editing deletes the root page. For each Page Deleted, Editing removes the page if necessary, signals session closure, deletes its direct children in parallel and finally drops its content. Each child gets its own Page Deleted, so the cascade continues down the tree. Discussion independently removes threads.

Each step can retry after a failure. Once deletion is accepted, no downstream business rule can veto it, so the services need neither a coordinator nor compensating actions. [Cross-service tests](implementation.html#cross-service-cascades) interrupt the cascade and check what remains after restart.
