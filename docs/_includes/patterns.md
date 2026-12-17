## Patterns

The microservice patterns Gotion applies, gathered in one place. Most of them are described where the decision that needs them is taken; the table names the problem each one solves and links to that description. Observability has no other place in the design, so it is described below.

| Category | Pattern | Where | Problem it solves | Described in |
|---|---|---|---|---|
| Decomposition | Decompose by subdomain | Every service | A change to one model stays in one service (QA-09), each service migrates only its own schema (QA-08), a crash of Editing leaves the other services working (QA-04) | [Decomposition](#decomposition) |
| Data management | Database per Service | Every service | No store is shared, so no schema change concerns two services (QA-08, QA-09) | [Repository view](#components-and-connectors) |
| Data management | Aggregate | Every bounded context | One command changes one aggregate in one transaction, so each invariant is checked in one place and no transaction spans two services | [Tactical Design](#tactical-design) |
| Data management | Domain Event | Every upstream context | A context reacts to a change in another without the producer knowing who listens | [Event-based view](#components-and-connectors), [Contracts](#contracts) |
| Data management | Event Sourcing | Editing | An edit is acknowledged after one durable append, within QA-01, and survives a crash (QA-04) | [ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) |
| Transactional messaging | Transactional Outbox | Account, Membership, Discussion | A committed change and its outgoing events survive a service restart together, including role revocations (QA-06) | [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) |
| Transactional messaging | Polling Publisher | Account, Membership, Discussion | Pending events reach Kafka after an outage without adding a CDC connector | [Event delivery](#event-delivery), [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) |
| Querying | CQRS | Editing, local copy of the roles | Editing checks the role of every edit without a call to Membership on the path of the ack (QA-01), and keeps working while Membership is down | [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) |
| Querying | API Composition | API gateway, Workspace directory | The client gets the workspaces of a user, owned by Membership and Account, in one request, and no copy of them has to be kept in sync | [API Composition](#api-composition) |
| Communication | Messaging | Every upstream context, through Kafka | The domain events reach their consumers without the producer waiting for them | [Event-based view](#components-and-connectors), [Event delivery](#event-delivery) |
| Communication | Remote Procedure Invocation | The five queries between services | A command checks data owned by another context before it runs | [Dependencies at run time](#dependencies-at-run-time) |
| Communication | Circuit Breaker | The adapters of those queries | A callee that is down costs a quick refusal instead of a timeout on every command, and a failure always refuses (QA-06) | [Dependencies at run time](#dependencies-at-run-time) |
| Communication | Idempotent Consumer | Every Kafka consumer | Kafka delivers an event at least once, and a repeated one must change nothing | [Contracts](#contracts) |
| Communication | API Gateway | Entry point of the client | One place authenticates every request and routes it, the WebSocket of a page to the instance of Editing that owns it | [Components and Connectors](#components-and-connectors), [State and scaling](#state-and-scaling), [ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) |
| Security | Access Token | Gateway, Account | The gateway checks the identity on every request without calling Account, from a JWT that Account signs and the browser sends in a cookie; the token carries no role, so a change of role needs no new token (QA-06) | [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership), [ADR-09](#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie) |
| Testing | Consumer-driven contract test | The pipeline of each producer | A change that breaks a consumer, in the same language or the other one (ADR-04), fails before it is merged | [Contracts](#contracts), [Contract tests](implementation.html#contract-tests) |
| Cross-cutting concerns | Microservice Chassis | API gateway and every service, one chassis per runtime | Health checks, metrics, configuration, logs, messaging, the outbox and the calls to other services are built once for each runtime, not in every service | [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries) |
| Cross-cutting concerns | Externalized Configuration | Every service | The same image runs in every environment, configured by environment variables from a ConfigMap or a Secret in Kubernetes, and from Compose (QA-08) | [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries) |
| Cross-cutting concerns | Server-side discovery | Kubernetes Services | A caller reaches a service by the DNS name of its Service, and Kubernetes picks the replica, with no registry of our own | [State and scaling](#state-and-scaling) |
| Deployment | Service per container | Every service | Each service is built, shipped and restarted on its own, whatever its runtime (ADR-04) | [Deployment](devops.html#deployment) |
| Deployment | Service deployment platform | Kubernetes | The platform restarts, scales and routes the instances, with no script of our own (QA-04) | [Deployment](devops.html#deployment) |
| Observability | Health Check API | Every service | Kubernetes restarts an instance that is stuck and sends traffic only to one that is ready (QA-04) | [Observability](#observability) |
| Observability | Application Metrics | Every service and the client | The runtime scenarios are measured while the system runs (QA-01 to QA-04, QA-06, QA-07) | [Observability](#observability) |
| Observability | Exception Tracking | Every service and the client, in development only | Unhandled errors reach the developers in one place, with their stack trace, and an installation calls no external service (BR-01) | [Observability](#observability) |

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

A command changes the store of its service and publishes an event on Kafka. No transaction spans a database and Kafka, so each service keeps the two writes together in one of two ways.

**Transactional Outbox and Polling Publisher** ([ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling)). Account, Membership and Discussion store each outgoing event in their own database, in the same transaction as the change that raises it. A background publisher, the Forwarder of Watermill ([ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries)), polls pending rows, sends them to Kafka in order within each aggregate and marks them as sent only after acknowledgement. A restart resumes the pending work; a failure after publication can cause a duplicate, which the idempotent consumer ignores. The publisher coordination, cleanup and tests are specified in ADR-05. Notification publishes no events and needs no outbox.

Editing keeps direct publication after the operation is stored in its session log and applied to the tree. Its producer retries from memory, so Page Deleted or Block Deleted can still be lost if Editing stops before Kafka acknowledges them, leaving orphan threads in Discussion. A Page Deleted that a policy publishes on an event, as on Workspace Deleted or on the Page Deleted of the parent page, goes out before that event is recorded as applied, so it can be repeated but not lost. This accepted limit does not affect the durability of acknowledged edits in ADR-02. The outboxes protect the other services' events, including Member Removed, but do not guarantee delivery within QA-06's bound during an outage.

**Cascades without a saga.** Workspace Created makes Membership create the membership and Editing the root page; Workspace Deleted makes both delete them, and the Page Deleted that Editing then publishes makes Discussion delete the threads and Editing itself delete the sub-pages, each with a Page Deleted of its own that carries the cascade a level down, then the session and the content of the page. Each step is a local transaction started by the event of the step before, with no coordinator. No step can be refused by a rule of its context, so none has to undo the steps before it, and the cascade needs neither an orchestrator nor compensations. Kafka's at-least-once delivery and the idempotent consumers make a published event's step happen eventually once the services recover. An event lost before publication by Editing can still stop a cascade that starts from an edit, but not the one from Workspace Deleted. A sub-page whose deletion a stop cut off is still found by the deletion of its parent, which looks for the sub-pages in the page tree rather than in the page blocks. A policy that could be refused would turn its cascade into a saga.
