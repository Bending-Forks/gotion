## Architecture

### Components and Connectors

The web client reaches five domain services through the API gateway. Editing shares the client's CRDT package on Node.js. The other services and the gateway use Go ([ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go), [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries)).

![Components and connectors of Gotion]({{ '/assets/components-and-connectors/gotion.svg' | relative_url }})

| Connector | Responsibility |
|---|---|
| REST | The gateway authenticates protected requests, routes them and [composes the directory](#api-composition). [Service queries](#dependencies-at-run-time) are synchronous. |
| WebSocket | The gateway authenticates each upgrade and [routes each open page](#state-and-scaling) to its Editing instance. |
| Kafka | Each upstream context publishes on its own topic. The aggregate key keeps related events in one partition. Consumers handle duplicates. |
| Database access | Only the owning service reads, writes and migrates its database. |
| Metrics | Prometheus scrapes `/metrics`. Grafana queries Prometheus for dashboards and alerts. |

The next three UML views isolate one connector style each. The [draw.io](https://www.drawio.com) sources sit beside the SVGs in `assets/components-and-connectors/`. Run `render.sh` there to export them.

**Event-based.** Kafka carries events across the [context map](#context-map). Editing also consumes its own Page Deleted to [delete descendants](#page). Account, Membership and Discussion publish through an [outbox](#adr-05-go-publishers-use-a-transactional-outbox-with-polling). Editing [publishes directly](#event-delivery).

[Page sessions](#real-time-editing-session) carry edits, presence (US-08) and page tree notifications over WebSocket. Presence bypasses the log and needs no acknowledgement. The client reads the [page tree](#editing-1) over REST and joins the selected page (QA-03).

![Event-based view of Gotion]({{ '/assets/components-and-connectors/event-based.svg' | relative_url }})

**Data flow.** The adapter applies edits locally. Editing [checks access](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) and applies the [tree rules](#page-block-tree). The filters share session state. A refusal rolls back the edit and its dependent edits on the author's replica. After [commit](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) and any sub-page creation, Editing sends the ack, then relays the edit in page order. The ack separates QA-01 from QA-02. [Observability](#observability) explains how the browsers measure them.

![Data-flow view of one edit operation]({{ '/assets/components-and-connectors/data-flow.svg' | relative_url }})

On [resume](implementation.html#editing-client), the client replays missed operations and resends outstanding edits. A fresh snapshot loses pending edits absent from the log. [Editing service](implementation.html#editing-service) covers failed appends and buffer exceptions.

| Pipe | Capacity and backpressure | End of stream |
|---|---|---|
| Browser | One synchronous call at a time. Each stage waits for input. | Page closes or becomes read-only. |
| WebSocket | Editing closes slow connections (4503) above a 1 MiB backlog. Join replies, the first message in an empty buffer and Session Closed are exempt. | The socket closes. |
| Editing | One writer per page, up to 1 000 waiting operations after access checks. Overflow closes the submitting connection (4503). | Session closure drops queued operations. |
| Kafka producer | Up to 100 000 events or 1 GiB. Editing retries failed sends without delaying the ack. | A crash can lose pending events. |

**Repository.** Each service owns a [PostgreSQL database](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own) and migrates it independently (QA-08). Editing rebuilds page content from snapshots and the operation log. Generic [CRDT operations](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations) let new block types reuse that schema (QA-09). Page metadata, replica ownership and access grants use ordinary rows. Only Prometheus accesses its time-series store.

![Repository view of Gotion]({{ '/assets/components-and-connectors/repository.svg' | relative_url }})

### Hexagonal Architecture

In each of the five domain services, the hexagon contains the [domain model](#tactical-design) and application services. REST handlers, WebSocket handlers and Kafka consumers call inbound ports (commands, queries and policies) directly. The application declares outbound interfaces for repositories and services such as `AccessLookupService`. Adapters implement these ports.

![Hexagonal architecture of each service]({{ '/assets/components-and-connectors/hexagonal.svg' | relative_url }})

Only Account, Membership and Editing expose a Query API. Callers handle [timeouts, retries and circuit breaking](#dependencies-at-run-time). Notification needs no HTTP client or outbox because it neither queries other services nor publishes events. Kafka consumers translate events where the context map calls for an anticorruption layer.

Editing logs operations (ADR-02) and relays them over WebSockets. HTTP and WebSocket adapters record [metrics](implementation.html#monitoring), keeping Prometheus outside the domain. Unit tests can replace adapters with in-memory implementations. [Integration tests](implementation.html#testing) use PostgreSQL and Kafka.
