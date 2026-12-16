## Microservices

Each bounded context of the [strategic design](#bounded-contexts) runs as one microservice. This section says why the system is split that way, what each service offers and needs, how the services depend on each other at run time, how they keep their state and scale, and which contracts hold them together. The patterns the services rely on are in [Patterns](#patterns).

### Decomposition

The system is decomposed by subdomain. Each [subdomain](analysis.html#subdomains) belongs to one bounded context, and each bounded context is one service, with its own process, container image, database and deployment.

| Service | Subdomains | Type | User stories | Runtime |
|---|---|---|---|---|
| Account | Identity, Workspace organisation | Generic, supporting | US-01, US-02 | Go |
| Membership | Membership and roles | Supporting | US-03 | Go |
| Editing | Page content, Real-time collaboration | Core | US-04, US-05, US-06, US-07, US-08 | Node.js |
| Discussion | Discussion | Supporting | US-09 | Go |
| Notification | Notification | Generic | US-10 | Go |

The runtimes are settled by [ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go).

With one service per bounded context, the boundary of a model is also the boundary of a deployment: a change to a model is a change to one service, which is built, tested, versioned and deployed alone. Three scenarios rely on it:

- **QA-09.** A new block type changes Editing and the client, and no other service.
- **QA-08.** Each service migrates its own schema, so no migration needs two services at once.
- **QA-04.** A crash of Editing stops the editing of pages and the opening of new threads, not signing in, inviting or commenting on the threads already open: only Discussion calls Editing, once for each new thread.

**Why not smaller services.** A further split would put a network call inside a rule that one service now keeps on its own:

- Splitting page content from real-time collaboration would put a hop between the session and the Page Block Tree. The tree checks every operation before the ack, so the hop would be on the path of every keystroke, which QA-01 and QA-02 bound. The same holds for a service per aggregate of Editing.
- Splitting identity from workspace organisation would turn two steps of Account into calls between services: a workspace is created through `createWorkspace` on User, so that it always has a registered creator, and the main workspace, the last one the user opened, is kept on User. Identity is a generic subdomain, so if it is later covered by an existing component, Account is where that component plugs in, and the split can be made then.

**Why not fewer services.** Two merges were worth weighing:

- **Account with Membership.** They are the tightest pair of the [context map](#context-map): each publishes events the other consumes, and each queries the other while it runs a command ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). One service would drop both queries. They stay apart because Membership is the upstream of four contexts, all of them through the roles, while the identity in Account may be replaced by an existing component: together, replacing identity would touch the service that every other context asks for the roles. If the two keep changing together, the merge is the first decision to revisit.
- **Notification inside Discussion,** which raises the mentions. Notification also tells about invitations, which come from Membership, so inside Discussion it would make Discussion consume the events of Membership again, which ADR-03 removed. On its own, Notification only subscribes, and no service depends on it at run time.

### Services

What each service offers and needs. The *client API* goes through the API gateway; the queries answered to other services, the events and the channels they travel on are its published language ([context map](#context-map)). Every event is published on Kafka keyed by the identity of its aggregate. A service publishes only the events that another context subscribes to: the policies that react to events of the same service, such as the deletion cascade inside Editing, run inside it and are not part of its published language.

#### Account

| Aspect | Description |
|---|---|
| Responsibility | Users, their profiles and workspaces (`User`, `Workspace`), US-01, US-02 |
| Client API | Register, Sign in, Sign out, Change name, the profile of the user and those of a batch of users, Create, Rename, Open and Delete workspace. Sign in sets the token the gateway checks, a JWT in an `HttpOnly` cookie that carries only the identity of the user (ADR-03, ADR-09), and is rate limited per account (QA-07) |
| Answers | The `UserId` registered with an email address, to Membership; the names of a batch of workspaces and the main workspace of a user, to the gateway for the [Workspace directory](#api-composition) |
| Asks | Membership: the role of the user in the workspace, which must be Admin before Rename and Delete workspace, and any role before Open workspace, which saves it as the main workspace; which users of a batch share a workspace with the reader, before their profiles |
| Publishes | Workspace Created, Workspace Deleted |
| Consumes | Member Removed, Member Left and Workspace Membership Deleted, as a conformist, to clear a main workspace the user has lost |
| Owns | The users, with their names, and the workspaces, as current state; the store keeps the email address unique |

#### Membership

| Aspect | Description |
|---|---|
| Responsibility | Members, roles and invitations (`Workspace Membership`), US-03 |
| Client API | Invite member, Accept and Decline invitation, Change member role, Remove member, Leave workspace; the members and invitations of a workspace |
| Answers | The role of a user in a workspace, to Account and Editing; which of a set of users are members of a workspace, to Discussion; the workspaces of a user with the role in each, to the gateway for the [Workspace directory](#api-composition); which of a set of users share a workspace with a user, to Account. A workspace that does not exist is answered as one the user is not a member of (QA-06) |
| Asks | Account: the `UserId` of an email address, before Invite member |
| Publishes | Member Joined, Member Role Changed, Member Removed, Member Left, Workspace Membership Deleted, Member Invited |
| Consumes | Workspace Created and Workspace Deleted, as a conformist, to create and delete the membership of a workspace |
| Owns | One Workspace Membership per workspace, as current state |

#### Editing

| Aspect | Description |
|---|---|
| Responsibility | Pages and their content (`Page`, `Page Block Tree`, `Real-time Editing Session`), US-04 to US-08; the one relay of the operations of a page (ADR-01) |
| Client API | One WebSocket per open page: Join and Leave session, Submit edit, then the snapshot of the page in the answer to Join session, the ack or the refusal of each operation, the operations of the others, the presence, Page Tree Changed and Session Closed. Over REST: Set title, icon, cover; the page tree of a workspace, every page with its parent, title, icon and cover; the measures of the client, which Editing exposes on `/metrics` ([Observability](#observability)) |
| Answers | Discussion: the workspace of a page, which a `PageId` does not tell |
| Asks | Membership: the role of a user, only when the local copy of the roles has no row (ADR-03) |
| Publishes | Page Deleted, Block Deleted, for Discussion; Page Deleted for Editing itself as well |
| Consumes | Workspace Created and Workspace Deleted, as a conformist, to create and delete the root page; Member Joined, Member Role Changed, Member Removed, Member Left and Workspace Membership Deleted, through an anticorruption layer that turns a role into *read* or *change*; its own Page Deleted, to delete the sub-pages, the session and the content of the page |
| Owns | Event-sourced (ADR-02): the session log of every page, snapshots of the Page Block Trees, the pages, the numbered replicas of each page with their users ([CRDT package](implementation.html#crdt-package)) and the local copy of the roles |

When a user opens a workspace, the client reads its page tree over REST, `GET /v1/workspaces/{workspaceId}/pages`: every page of the workspace, each with its parent, title, icon and cover. The root page is the one with no parent, and that is how the client learns its `PageId`, a UUID that Editing drew when Workspace Created arrived. The client draws the sidebar from the tree, and each page block shows from it the title, icon and cover of its sub-page. To open a page, the root page first and then any page of the sidebar, the client joins its session over its WebSocket, and the answer carries the snapshot ([Components and Connectors](#components-and-connectors)). The tree stays out of the session for two reasons. A session opens on a `PageId`, which for the root page is what the client is missing. And a session belongs to one instance of Editing, while the pages of a workspace are spread over all of them once there is more than one ([State and scaling](#state-and-scaling)). The gateway does not add the root page to the workspace directory either, which it composes from Account and Membership ([API Composition](#api-composition)): the directory would then depend on Editing, and a crash of Editing would also stop users from switching workspace (QA-04).

**The read model is the table of the pages.** Each page is one row of the store of Editing, with its workspace, its parent and its metadata, and the query of the page tree selects the rows of one workspace. Nothing else holds the metadata: the page block keeps only the `PageId` of its sub-page ([Page](#page)), so a new title changes one row and no tree. The other way was a projection of its own, fed by the events of Page, but it would hold the same columns as the table, only later. Any member may read the tree, whatever the role, and a non-member gets the same 404 as for a workspace that does not exist (QA-06). The query and Set title, icon, cover only read and write the store that the instances share, so any instance answers them ([State and scaling](#state-and-scaling)).

**How current the tree is.** In Editing the tree is never stale: the store is one PostgreSQL server, not replicated, so a query that starts after Set title, icon, cover has committed reads the new metadata. The copy that the client keeps can be stale. The client reads the tree again each time it opens a page, alongside Join session, so that the open timed by QA-03 does not wait for it, and it writes its own Set title, icon, cover into its copy once Editing has answered. It keeps only the answer to its latest read, and drops one it asked for before its own change was answered, so an older tree never overwrites a newer one or the user's own change. The client that sent the change shows it at once; the other members, and the same user in another tab or on another device, see it once Editing has told their session that the tree changed and their read has come back (*Pushing the changes*, below). The policies leave three gaps, and the client bridges each. A page block may name a sub-page that the copy does not hold, either because the client has just inserted it and Editing has not acknowledged it yet, or because the copy is older than the page block: one that Editing acknowledged or relayed already has its sub-page, which the policy creates before the ack. The client shows it as untitled until its next read. During a deletion the tree may still hold the descendants of a page already deleted, since the policies delete them after it, one level at a time: the sidebar shows only the pages that reach the root page through their parents. Right after Workspace Created the tree may have no root page, until the policy creates it: the client asks again.

**Pushing the changes.** Every session open on a page of the workspace shows the sidebar, so Editing tells each of them when the tree changes, and the client reads the tree again ([ADR-13](#adr-13-editing-tells-the-open-sessions-of-a-workspace-that-its-page-tree-changed)). The sessions of a workspace are spread over the instances, while the change may come from any of them, through Set title, icon, cover or through a policy, so it goes through the store they share: a trigger on the table of the pages sends the workspace of each row created, changed or deleted with `NOTIFY` on a channel of PostgreSQL, which every instance listens to with `LISTEN`, as it does for the exits of the members who lose the access ([Editing service](implementation.html#editing-service)). PostgreSQL delivers the notification once the transaction commits, so the read that follows finds the change, and never for a transaction rolled back. Each instance forwards it to its own connections of that workspace as Page Tree Changed, the only message of the session that is not about its page. The message carries nothing, since the read that follows brings the whole tree, so a message lost or late costs only the wait for the next one. A notification is lost while the connection of an instance to PostgreSQL is down, and a client misses those sent before its session joins: after each new connection every instance tells all its sessions, and the client reads the tree again at each join, the first one included. What is left is a window of a round trip or two, from the commit to the answer of the read. Set title, icon, cover writes the whole metadata and the last write to commit wins, so a member who changes the icon within that window, while another changes the title, sends back the title they still see and undoes the other change. Writing only the fields that changed would leave to the last write only the concurrent changes of the same field, at the price of a command that merges into the row: it is left for later.

#### Discussion

| Aspect | Description |
|---|---|
| Responsibility | Comment threads on pages and blocks (`Comment Thread`), US-09 |
| Client API | Post comment, which opens a new thread with its first comment or adds one to an open thread, Resolve thread; the threads of a page |
| Answers | Nothing |
| Asks | Membership: whether the author, the users mentioned and whoever resolves are members, in one query per command, and whether whoever reads the threads of a page is one, when the page has any; Editing: the workspace of the page, once, when a thread opens on it |
| Publishes | Comment Posted, for Notification |
| Consumes | Page Deleted and Block Deleted, as a conformist, to delete the threads anchored to them |
| Owns | The comment threads, as current state |

#### Notification

| Aspect | Description |
|---|---|
| Responsibility | The in-app notifications of invitations and mentions (`Notification`), US-10 |
| Client API | The notifications of the user, Mark as read |
| Answers | Nothing |
| Asks | Nothing |
| Publishes | Nothing |
| Consumes | Member Invited and Comment Posted, through an anticorruption layer that turns them into its own `Subject`, an invitation or a mention |
| Owns | The notifications, as current state |

### Dependencies at run time

A synchronous call couples the caller to the callee in time: the caller's command can only complete while the callee is up, so the availability of the command is at most the product of the availabilities of the two services. An event couples them only eventually: the producer does not wait, and a consumer that is down reads the event from Kafka when it is back. Gotion keeps the synchronous calls between services to the six that check data owned by another context before a command or a read:

| Caller | Callee | Query | Before | If the callee fails |
|---|---|---|---|---|
| Account | Membership | Role of a user | Rename, Open, Delete workspace | The command is refused; an unanswered Open leaves the main workspace as it was |
| Account | Membership | Which users share a workspace with the reader | The profiles of other users | The profiles are not answered; the user still reads their own |
| Membership | Account | `UserId` of an email address | Invite member | The command is refused |
| Editing | Membership | Role of a user, only without a row in the local copy | Join session, Submit edit, Set title, icon, cover, the page tree | The command is denied; the page tree is not answered |
| Discussion | Membership | Which users are members | Post comment, Resolve thread, the threads of a page that has some | The command is refused; the threads are not answered |
| Discussion | Editing | The workspace of a page | Post comment that opens a thread | The command is refused |
| API Gateway | Membership, then Account | The workspaces of a user with their roles; the names of those workspaces and the main workspace | Workspace directory | The request fails |

Membership is the one service asked by three others and by the gateway. Editing is asked only by Discussion, for the workspace of a page, and no service calls Discussion or Notification. A crash of Membership therefore stops renaming and deleting workspaces, inviting, commenting, reading the comments of a page that has some, listing the workspaces of a user and reading the profiles of the others, but not the editing of the pages whose roles Editing already holds. A crash of Editing also stops opening threads, while comments on the threads already open go on. Account and Membership call each other, so each one's availability depends on the other's, as ADR-03 records.

Every call is made by the adapter of a port, before the command reaches the aggregate (see [Building blocks](#building-blocks)), so the policy for a failure lives in that adapter, and the domain never waits on the network:

- **Fail closed.** A call that fails, times out or finds the circuit open ends in a refused command, never in an allowed one, as QA-06 requires.
- **Timeout.** Each call has a timeout well within the budget of the command that waits for it, so a slow callee never holds the caller's requests until they pile up. The values are set once the services are measured on the reference deployment.
- **One retry.** The queries only read, so the adapter retries a failed one once, within the same timeout.
- **Circuit breaker.** After repeated failures the adapter stops calling the callee for a while and refuses at once, then lets one call through to check whether the callee is back. A callee that is down then costs its callers a quick refusal instead of a timeout on every command.

Account, Membership and Discussion do not wait for Kafka to run a command: they store outgoing events with the state in their own Transactional Outbox, and a Polling Publisher sends them when Kafka is available (ADR-05). A consumer that is down catches up later. A removed member keeps editing until Editing applies Member Removed; QA-06 bounds that delay in normal operation, including the wait in the outbox, not during an outage. Editing still publishes directly and can lose an outgoing event if it stops before Kafka acknowledges it; its readiness also requires Kafka. [Event delivery](#event-delivery) describes that remaining limit.

### API Composition

The API gateway builds the *Workspace directory* on demand, so the client gets the workspaces of the signed-in user in one request (US-02). The gateway takes the `UserId` from the verified sign-in token, never from a user identifier supplied by the client (QA-06), then:

1. asks Membership for the `WorkspaceId` and role of each workspace the user belongs to;
2. asks Account for the names of those workspaces, in batches of at most 100, and for the user's main workspace;
3. joins the answers by `WorkspaceId` and returns the directory, marking the main workspace only if it is among the user's memberships.

The gateway keeps no copy of this view and reads each service through its API. It holds no business rule either: joining by `WorkspaceId` and leaving out a main workspace the user no longer belongs to only shape the answer, since Account itself clears a main workspace the user has lost when Member Removed, Member Left or Workspace Membership Deleted arrives, and every rule on workspaces and roles stays in Account and Membership. A workspace already deleted in Account is omitted while its membership is being removed by policy. If either service fails to answer, the directory request fails rather than returning an incomplete list. Account owns the workspace data and the main workspace, and Membership owns the memberships and roles.

### State and scaling

Account, Membership, Discussion and Notification keep their durable state in their databases; the first three also keep their pending outgoing events there. Each one runs as a Kubernetes Deployment, whose replicas are interchangeable behind a Service; a caller finds a service by the DNS name of its Service, and Kubernetes picks the replica (server-side discovery); Editing is reached instead by the stable name of each instance, as below, except for the REST requests of the client and the query of Discussion, which any instance answers from its database, so the gateway and Discussion send them to the name of the headless Service of Editing, which resolves to every instance. The replicas of a service share the Kafka partitions of each topic it reads in one consumer group; Editing has one group per topic, so that an event of Account or of Editing itself waiting in its handler does not hold up those of Membership ([Editing service](implementation.html#editing-service)). A group gives each event to one replica, so an event that has to reach every instance of Editing, such as one that takes the access from a member whose sessions may be on any instance, or the Page Deleted of a page whose session may be on any of them, goes on from the instance that applies it as a `NOTIFY` of PostgreSQL, which every instance listens to and gets only once the transaction that sends it commits. Since every event is keyed by its aggregate, the events of one aggregate still reach one replica in order. Each publishing Go service runs its polling task in the same process; a database lock permits only one active publisher across its replicas, preserving the order of each aggregate's events (ADR-05). Notification publishes nothing and needs no outbox or publisher. The prototype runs one replica of each. Each service has one PostgreSQL server of its own, not replicated ([ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)): the reference deployment is a single node, so replicating or partitioning the stores is out of scope.

Editing is different: it holds the session of every open page, with its collaborators and the replica of its tree, and it is the one relay of the operations of a page.

The CRDT needs every operation of a page to go through the same relay (ADR-01), so a page belongs to one instance of Editing, chosen by a fixed rule instead of an assignment kept somewhere: the instances form a Kubernetes StatefulSet, and page `P` belongs to the instance `hash(P) mod N` ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)). The gateway reads `P` from the path of the WebSocket and forwards it to that instance by its stable DNS name (`editing-k.editing`), so no table of assignments and no service discovery are needed. Only the session needs the instance of its page. The REST requests of the client, Set title, icon, cover and the page tree, only read and write the store that the instances share, and no instance keeps the metadata in memory, so the gateway sends them to any instance through the Service of Editing ([Editing](#editing-1)). While one instance is down, the others still answer the page tree, and the client sees which pages exist even if it cannot open those of that instance. Editing scales out by raising `N`: the hash spreads the pages evenly, so each instance relays about `1/N` of them. When an instance crashes, Kubernetes replaces it with a new one under the same identity, which replays only its own pages whose log goes past their last snapshot (ADR-02) while the clients reconnect, skipping a page whose replay fails rather than blocking readiness for every other page: the pages stay with that identity, and nothing is rebalanced (QA-04). Two instances must never relay the same page at once, or the order of its operations splits. Three layers prevent a split: the StatefulSet starts the replacement only after the old instance has terminated; on `Join session` each instance checks `hash(P) mod N` against its own ordinal and closes a foreign page with `4503` without touching the database; and, whatever the orchestrator or caller does, each append to the session log carries the sequence number it expects for its page (and each snapshot extension compares and sets its expected `seq`), so an instance that falls behind gets its write refused and acknowledges nothing. On Kubernetes, Editing runs `N = 2` (`editing-0.editing` and `editing-1.editing`): a crash of one instance leaves only its pages read-only, for up to the 60 s of QA-04, while the pages of the other instance remain writable throughout, isolating process and pod crashes on the single-node cluster. With Compose (QA-08), Editing runs `N = 1`, a single container that restarts on failure, so every page is read-only during its restart. Changing `N` moves most pages between instances, so it is done with Editing stopped.

A client finds out that its instance is gone in one of two ways. When the process of Editing crashes, the kernel of its node closes its TCP connections, so the WebSocket closes at once and the client starts joining again; of the 60 s of QA-04 the restart, the replay of the log and at most 10 s of backoff are left. When a node fails or the network partitions, nothing closes and nothing arrives: the client sends a ping every 5 s and counts the connection as dead when no message from Editing comes within 10 s of a ping, so it notices in about 15 s at worst while its timers run on time; in a tab in the background Chrome fires them once a minute after five minutes, and the client may then take more than a minute, for a page nobody is looking at. On a node failure or partition, Kubernetes is the one that passes the 60 s, since the StatefulSet recreates the pod only once the old one is confirmed terminated: the system deliberately prioritizes safety (never two relays for the same page) over liveness. With the close event alone, a client in a silent partition, such as a laptop whose Wi-Fi dropped, would go on typing for minutes with no ack and no warning. A timeout on the ack would cost less, since it lives in the client alone, but a user who only reads would stay on a page that no longer changes, and an idle connection would get no traffic to keep a proxy such as the Ingress from closing it. The heartbeat covers both, and lets Editing tell which clients vanished, which would otherwise stay in the presence until TCP gives up: Editing sends a ping of the WebSocket protocol every 15 s, which the browser answers by itself, also in a tab in the background, and closes a connection that has not answered it by the next one. Both sides detect a failure by a timeout, so they can suspect an Editing that is only slow; a wrong suspicion costs a reconnection, since a rejoin and the operations submitted again duplicate nothing ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)). Before attempt `n` of joining again the client waits a random time between `0` and the lesser of `10 s` and `0.5 s × 2ⁿ`, so the clients of an instance that restarts do not all come back at once; it starts again from the first attempt after a join, and tries for as long as the page is open, which stays read-only meanwhile, since there is no offline editing ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)).

**Fault model, CAP trade-off and remaining single points of failure.** The design targets crash failures (Editing, its PostgreSQL, Kafka), omission failures (lost WebSocket frames, silent partitions, lost PostgreSQL commit replies) and timing failures (slow responses that trigger harmless reconnections), across transient, intermittent and permanent faults; arbitrary (Byzantine) failures are out of scope because every service runs inside the same controlled cluster. The riskiest faults are a crash of Editing's database and a split-brain where two instances relay the same page. Making a page read-only when its relay is unreachable is a CP choice for writes: availability for edits is sacrificed during a partition to preserve the single total order and rule checks of ADR-02, whereas an AP path using the CRDT for offline editing would require persisting unacknowledged operations across sessions and exposing conflict recovery to users, which is outside the scope. Stronger availability options for the relay (consistent hashing to reduce remapping to `1/N`, active-passive failover with leader election over a Kubernetes Lease or PostgreSQL lock, or active-active relaying requiring consensus for ADR-02's total order and raising read-your-writes and monotonic-reads issues across relays) are left out for the reasons in [ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing). Three other components remain single points of failure in the single-node prototype: Editing's PostgreSQL (non-replicated, [ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)), Kafka on one broker with replication factor 1, and the single-replica API gateway. Replicating containers on one physical host does not survive a host failure; on multiple physical nodes, the stateless gateway scales horizontally behind the Ingress, PostgreSQL runs primary-standby replication on separate hosts, and Kafka runs at least three brokers with replication factor 3.

### Contracts

The services are deployed and versioned separately, so what one of them shows to the others is a contract: the client API, the queries it answers and the events it publishes. Inside a service the model can change freely, and only a change of the contract concerns another service.

- **Each contract has a specification kept with its service.** The REST APIs, the client API and the queries alike, are described in OpenAPI; the events and their channels in AsyncAPI. The schema of each message is the source from which Go and TypeScript generate their types, since an event of Editing is published in TypeScript and consumed in Go, and the reverse (ADR-04). The schemas are JSON Schema, with no schema registry ([ADR-08](#adr-08-contracts-are-json-schema-with-no-schema-registry)).
- **Every event has the same envelope,** one JSON Schema for the whole system, `api/envelope.schema.json` at the root of the repository: `eventId`, its own identifier; `type` and `version`, the name of the event and the version of the schema of its body; `aggregateId`, the identity of its aggregate, which is also its Kafka key; `occurredAt`, when it happened, in UTC; and `data`, the body. The body carries the identities and values the consumers need, never an object of the producer's model, and repeats the identity of the aggregate under its own name, such as `workspaceId`, so that it reads on its own. Since the envelope is the same for every event, a consumer reads it first, skips an event it has already applied and picks the handler by `type` and `version`, and only then reads the body.
- **A compatible change keeps the version.** Adding an optional field is compatible: a consumer ignores a field it does not know. Removing or renaming a field, changing its type or its meaning is not: the producer publishes the new version next to the old one until every consumer has moved, then stops the old one. The queries follow the same rule, with the version in their path.
- **Every consumer is idempotent.** Kafka delivers an event at least once, so a consumer may read it twice, for instance after a restart of the consumer, or of a publisher that sent the event but had not marked it as sent (ADR-05). A consumer commits its offset only once the change the event causes is stored, and keeps the identifiers of the events it has applied, so a repeated one changes nothing. Many policies are idempotent anyway: deleting the threads of a page that has none changes nothing.
- **A contract test guards each contract.** The consumer states what it reads, and the test runs in the pipeline of the producer, so a change that breaks a consumer fails before it is merged. For the events, it checks that a consumer in one language reads what a producer in the other writes (ADR-04). [Contract tests](implementation.html#contract-tests) describes how.

Every service keeps its specifications in the `api/` folder at its root, Account for instance:

```text
api/
└── envelope.schema.json          the envelope of every event
services/account/api/
├── openapi.yaml                  the client API and the queries
├── asyncapi.yaml                 the channel of Account and its events
├── events/
│   ├── workspace-created.v1.json the body of each version of an event
│   └── workspace-deleted.v1.json
└── contracts/<consumer>/         what each consumer reads
```

- **`openapi.yaml`** is in OpenAPI 3.1. The client API is under `/v1/`, and the gateway forwards it with the identity of the signed-in user in `X-User-Id` (ADR-09). The queries for other services are under `/internal/v1/` and take the user as a parameter; the gateway never forwards them, so a client cannot ask, for instance, which user an email address belongs to. The version in the path is the major one, raised only by a change that is not compatible. Errors are answered as `application/problem+json` (RFC 9457), and a status code means the same in every service: 400, a request that does not match its schema; 403, a member whose role does not allow the command; 404, something that does not exist, and equally a workspace the user is not a member of, so that a non-member cannot tell the two apart (QA-06); 409, a command the rules of the aggregate refuse in its present state, such as removing the last Admin; 422, a well-formed request that names something another service does not know, such as an email address no user is registered with; 503, a service the command must ask did not answer, so the command is refused ([fail closed](#dependencies-at-run-time)).
- **`asyncapi.yaml`** is in AsyncAPI 3.0, with one channel: a Kafka topic named after the context (`account`, `membership`) that carries all its events. Kafka keeps the order only within a partition of one topic, so the events of one aggregate, of whatever type, stay in order only if they share the topic as well as the key: Member Joined and Member Removed for the same workspace, for instance. Each message is the envelope with its `type` and `version` fixed and the schema of its body as `data`.
- **`events/<event>.v<version>.json`** holds the JSON Schema of the body of one version of an event, the file from which Go and TypeScript generate their types. A new version is a new file next to the old one. The envelope has one type in each runtime, in its chassis.
- **`contracts/<consumer>/`** holds the examples of each consumer ([Contract tests](implementation.html#contract-tests)).

The protocol between the client and Editing is not one of these contracts: both import it from the same package as the CRDT, and they are upgraded together (ADR-01, ADR-04). The operations in the session log are the exception, because they outlive the version that wrote them: each one carries the version of the protocol, so that the older ones can still be replayed (ADR-02).
