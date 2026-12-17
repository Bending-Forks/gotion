## Microservices

Each bounded context of the [strategic design](#bounded-contexts) runs as one microservice. This section says why the system is split that way, what each service offers and needs, how the services depend on each other at run time, how they keep their state and scale, and which contracts hold them together. The patterns the services rely on are in [Patterns](#patterns).

### Decomposition

The system is decomposed by subdomain. Each [subdomain](analysis.html#subdomains) belongs to one bounded context, and each bounded context is one service, with its own process, container image, database and deployment.

| Service | Subdomains | Type | User stories | Runtime |
|---|---|---|---|---|
| Account | Identity, Workspace organisation | Generic, supporting | US-01, US-02 | Go |
| Membership | Membership and roles | Supporting | US-03 | Go |
| Editing | Page content, Real-time collaboration | Core | US-02, US-04, US-05, US-06, US-07, US-08 | Node.js |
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
| Responsibility | Pages, content and one relay per page for [real-time collaboration](#real-time-editing-session) (US-02, US-04 to US-08, ADR-01) |
| Client API | One WebSocket per open page for [session commands and replies](implementation.html#crdt-package), including snapshots on first join and missed edits on resume. REST for page metadata, the workspace tree, Markdown ZIP export for Admins and [client timings](#observability). |
| Answers | Discussion asks which workspace owns a page. |
| Asks | Membership checks every export. For page access, Editing consults Membership only if the local copy and cached denials miss (ADR-03). |
| Publishes | Page Deleted and Block Deleted to Discussion |
| Consumes | Editing follows Account's workspace events to create or delete the root page. Its anticorruption layer maps Membership roles to read or change access. Editing consumes its own Page Deleted to remove descendants, sessions and content. |
| Owns | The [session log](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) and snapshots reconstruct page content. Separate tables hold page metadata and hierarchy, replica ownership, sub-page claims and access rights. |

When a user opens a workspace, the client reads its page tree over REST, `GET /v1/workspaces/{workspaceId}/pages`: every page of the workspace, each with its parent, title, icon and cover. The root page is the one with no parent, and that is how the client learns its `PageId`, a UUID that Editing drew when Workspace Created arrived. The client draws the sidebar from the tree, and each page block shows from it the title, icon and cover of its sub-page. To open a page, the root page first and then any page of the sidebar, the client joins its session over its WebSocket, and the answer carries the snapshot ([Components and Connectors](#components-and-connectors)). The tree stays out of the session for two reasons. A session opens on a `PageId`, which for the root page is what the client is missing. And a session belongs to one instance of Editing, while the pages of a workspace are spread over all of them once there is more than one ([State and scaling](#state-and-scaling)). The gateway does not add the root page to the workspace directory either, which it composes from Account and Membership ([API Composition](#api-composition)): the directory would then depend on Editing, and a crash of Editing would also stop users from switching workspace (QA-04).

**The read model is the table of the pages.** Each page is one row of the store of Editing, with its workspace, its parent and its metadata, and the query of the page tree selects the rows of one workspace. Nothing else holds the metadata: the page block keeps only the `PageId` of its sub-page ([Page](#page)), so a new title changes one row and no tree. The other way was a projection of its own, fed by the events of Page, but it would hold the same columns as the table, only later. Any member may read the tree, whatever the role, and a non-member gets the same 404 as for a workspace that does not exist (QA-06). The query and Set title, icon, cover only read and write the store that the instances share, so any instance answers them ([State and scaling](#state-and-scaling)).

**How current the tree is.** In Editing the tree is never stale: the store is one PostgreSQL server, not replicated, so a query that starts after Set title, icon, cover has committed reads the new metadata. The copy that the client keeps can be stale. The client reads the tree again each time it opens a page, alongside Join session, so that the open timed by QA-03 does not wait for it, and it writes its own Set title, icon, cover into its copy once Editing has answered. It keeps only the answer to its latest read, and drops one it asked for before its own change was answered, so an older tree never overwrites a newer one or the user's own change. The client that sent the change shows it at once; the other members, and the same user in another tab or on another device, see it once Editing has told their session that the tree changed and their read has come back (*Pushing the changes*, below). The policies leave three gaps, and the client bridges each. A page block may name a sub-page that the copy does not hold, either because the client has just inserted it and Editing has not acknowledged it yet, or because the copy is older than the page block: one that Editing acknowledged or relayed already has its sub-page, which the policy creates before the ack. The client shows it as untitled until its next read. During a deletion the tree may still hold the descendants of a page already deleted, since the policies delete them after it, one level at a time: the sidebar shows only the pages that reach the root page through their parents. Right after Workspace Created the tree may have no root page, until the policy creates it: the client asks again.

**Pushing the changes.** Every session open on a page of the workspace shows the sidebar, so Editing tells each of them when the tree changes, and the client reads the tree again ([ADR-13](#adr-13-editing-tells-the-open-sessions-of-a-workspace-that-its-page-tree-changed)). The sessions of a workspace are spread over the instances, while the change may come from any of them, through Set title, icon, cover or through a policy, so it goes through the store they share: a trigger on the table of the pages sends the workspace of each row created, changed or deleted with `NOTIFY` on a channel of PostgreSQL, which every instance listens to with `LISTEN`, as it does for the exits of the members who lose the access ([Editing service](implementation.html#editing-service)). PostgreSQL delivers the notification once the transaction commits, so the read that follows finds the change, and never for a transaction rolled back. Each instance forwards it to its own connections of that workspace as Page Tree Changed, the only message of the session that is not about its page. The message carries nothing, since the read that follows brings the whole tree, so a message lost or late costs only the wait for the next one. A notification is lost while the connection of an instance to PostgreSQL is down, and a client misses those sent before its session joins: after each new connection every instance tells all its sessions, and the client reads the tree again at each join, the first one included. What is left is a window of a round trip or two, from the commit to the answer of the read. Set title, icon, cover writes the whole metadata and the last write to commit wins, so a member who changes the icon within that window, while another changes the title, sends back the title they still see and undoes the other change. Writing only the fields that changed would leave to the last write only the concurrent changes of the same field, at the price of a command that merges into the row: it is left for later.

**Export workspace.** `GET /v1/workspaces/{workspaceId}/export` returns `application/zip` as a private, non-cacheable attachment. Any instance can reconstruct the pages from their committed operations in the shared store. The query opens no session, publishes no event and never changes the main workspace. Each page has a consistent version, but edits can commit between two page reads. If the tree and its links disagree, Editing fails the download so the Admin can retry. [Implementation](implementation.html#editing-service)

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
| Editing | Membership | Current role of the caller | Export workspace | No archive is sent |
| Discussion | Membership | Which users are members | Post comment, Resolve thread, the threads of a page that has some | The command is refused; the threads are not answered |
| Discussion | Editing | The workspace of a page | Post comment that opens a thread | The command is refused |
| API Gateway | Membership, then Account | The workspaces of a user with their roles; the names of those workspaces and the main workspace | Workspace directory | The request fails |

Membership is the one service asked by three others and by the gateway. Editing is asked only by Discussion, for the workspace of a page, and no service calls Discussion or Notification. A crash of Membership therefore stops renaming and deleting workspaces, inviting, commenting, reading the comments of a page that has some, listing the workspaces of a user and reading the profiles of the others, but not the editing of the pages whose roles Editing already holds. A crash of Editing also stops opening threads, while comments on the threads already open go on. Account and Membership call each other, so each one's availability depends on the other's, as ADR-03 records.

Every call is made by the adapter of a port, before the command reaches the aggregate (see [Building blocks](#building-blocks)), so the policy for a failure lives in that adapter, and the domain never waits on the network:

- **Fail closed.** A call that fails, times out or finds the circuit open ends in a refused command, never in an allowed one, as QA-06 requires.
- **Timeout.** Each call has a timeout well within the budget of the command that waits for it, so a slow callee never holds the caller's requests until they pile up. On the reference deployment, under the editing load of the benchmark, the 99.9th percentile of every query stayed within 25 ms, even over a new connection, and the slowest of 54 000 answers took 202 ms ([Benchmark](devops.html#queries-between-services)). Each timeout, retry included, is at least twice the slowest answer to its query, so a callee that is up does not reach it, and at most half the budget of the command. Editing asks Membership for a role when it checks an edit or a join whose role its copy does not hold yet, within the 500 ms of QA-01, so it waits 250 ms, against 110 ms for the slowest answer to that query. No scenario sets a time for the other callers, so their queries wait 500 ms. The commands of Account, Discussion and Membership are bounded only by the 10 s the API gateway waits for a service. The gateway composes the Workspace directory itself: it asks Membership once, and Account once for every 100 workspaces and once for the main workspace, so a user with up to 100 workspaces and invitations waits at most 1.5 s for it.
- **One retry.** The queries only read, so the adapter retries a failed one once, within the same timeout.
- **Circuit breaker.** When the calls to a callee keep failing, the adapter stops calling it for 5 s and refuses at once, then lets one call through to check whether the callee is back. A callee that is down then costs its callers a quick refusal instead of a timeout on every command. A Go service opens the circuit after six failed calls in a row; Editing, whose library counts in a window, after at least six calls in 10 s of which more than 99 % failed, which below a hundred calls means all of them. A callee that is up stays far from the timeout, and each call already retries once, so six failures with no answer between them mean the callee is down, while one slow answer or one dropped connection never opens the circuit. The pause is short because the callees come back quickly: on the reference deployment Membership answered again within 2.2 s of being killed, and Editing is ready again within 3.7 s of a crash (QA-04). A pause of a minute, the default of gobreaker, would keep refusing commands for most of a minute after the callee is back, while a trial call every 5 s during a long outage costs the callee nothing.

Account, Membership and Discussion do not wait for Kafka to run a command: they store outgoing events with the state in their own Transactional Outbox, and a Polling Publisher sends them when Kafka is available (ADR-05). A consumer that is down catches up later. A removed member keeps editing until Editing applies Member Removed; QA-06 bounds that delay in normal operation, including the wait in the outbox, not during an outage. Editing still publishes directly and can lose an outgoing event if it stops before Kafka acknowledges it; its readiness also requires Kafka. [Event delivery](#event-delivery) describes that remaining limit.

### API Composition

The API gateway builds the *Workspace directory* on demand, so the client gets the workspaces of the signed-in user in one request (US-02). The gateway takes the `UserId` from the verified sign-in token, never from a user identifier supplied by the client (QA-06), then:

1. asks Membership for the `WorkspaceId` and role of each workspace the user belongs to;
2. asks Account for the names of those workspaces, in batches of at most 100, and for the user's main workspace;
3. joins the answers by `WorkspaceId` and returns the directory, marking the main workspace only if it is among the user's memberships.

The gateway keeps no copy of this view and reads each service through its API. It holds no business rule either: joining by `WorkspaceId` and leaving out a main workspace the user no longer belongs to only shape the answer, since Account itself clears a main workspace the user has lost when Member Removed, Member Left or Workspace Membership Deleted arrives, and every rule on workspaces and roles stays in Account and Membership. A workspace already deleted in Account is omitted while its membership is being removed by policy. If either service fails to answer, the directory request fails rather than returning an incomplete list. Account owns the workspace data and the main workspace, and Membership owns the memberships and roles.

### State and scaling

Account, Membership, Discussion and Notification keep their durable state in their databases, and the first three also their pending outgoing events. Each one runs as a Kubernetes Deployment whose replicas are interchangeable behind a Service: a caller uses the DNS name of the Service, and Kubernetes picks the replica (server-side discovery). The replicas of a service share the partitions of each topic it reads in one consumer group, and since every event is keyed by its aggregate, the events of one aggregate reach one replica in order. Editing has one group per topic, so that an event of Account or of Editing itself waiting in its handler does not hold up those of Membership ([Editing service](implementation.html#editing-service)). An event that has to reach every instance of Editing, such as one that takes the access from a member or deletes a page whose session may be on any instance, goes on from the instance that applies it as a `NOTIFY` of PostgreSQL, which every instance gets once the transaction commits. A database lock lets one replica at a time publish the outbox of a Go service, keeping the order of each aggregate's events (ADR-05). The prototype runs one replica of each, and each service has one PostgreSQL server of its own, not replicated ([ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)), since the reference deployment is a single node.

Editing is different: it holds the session of every open page, with its collaborators and the replica of its tree, and it is the one relay of the operations of a page (ADR-01). A fixed rule, not an assignment kept somewhere, gives each page its instance: page `P` belongs to instance `FNV-1a(P) mod N` of a Kubernetes StatefulSet, and the gateway forwards the WebSocket of `P` to that instance by its stable DNS name ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)). `N` is 2 on Kubernetes, where a crash of one instance leaves the pages of the other writable, and 1 with Compose (QA-08). The REST requests of the client, Set title, icon, cover, the page tree and the export, and the query of Discussion only read and write the store that the instances share ([Editing](#editing-1)), so they go to the headless Service of Editing, which resolves to every ready instance: while one instance is down, the page tree still loads, and only the pages of that instance cannot be opened.

Two instances must never relay the same page at once, or the order of its operations splits. Three layers prevent it: the StatefulSet starts a replacement only after the old pod has terminated; on `Join session` each instance closes a page of another instance with `4503` before touching the database; and each append to the session log, like each snapshot extension, carries the `seq` it expects for its page, so an instance that falls behind gets its write refused and acknowledges nothing. A crashed instance comes back under the same identity and replays only its own pages whose log goes past their last snapshot (ADR-02), skipping a page whose replay fails rather than holding back its readiness; nothing is rebalanced (QA-04).

A client finds out that its instance is gone in one of two ways. When the process of Editing crashes, the kernel closes its TCP connections, and the client starts to rejoin at once. When a node fails or the network partitions, nothing closes and nothing arrives, so both sides keep a heartbeat, with the thresholds of ADR-10. The client counts the connection dead within about 15 s, or more than a minute in a tab hidden for five minutes, where Chrome fires timers once a minute. Editing closes a connection that leaves its ping unanswered, which also takes out of the presence the clients that vanished. A timeout on the ack alone would leave a user who only reads on a page that no longer changes, and an idle connection would carry no traffic to keep a proxy such as the Ingress from closing it. Both sides can suspect an Editing that is only slow; that costs only a rejoin, since the operations submitted again are not stored twice ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)). The client rejoins after a randomized backoff, so the clients of a restarting instance do not all come back at once, and the page stays read-only meanwhile, since there is no offline editing ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)).

**Fault model, CAP trade-off and remaining single points of failure.** The design targets crash failures (Editing, its PostgreSQL, Kafka), omission failures (lost WebSocket frames, silent partitions, lost commit replies of PostgreSQL) and timing failures (slow answers that cause harmless rejoins), whether transient, intermittent or permanent; arbitrary (Byzantine) failures are out of scope, since every service runs inside one controlled cluster. The riskiest faults are a crash of the database of Editing and two instances relaying the same page. A page whose relay is unreachable turns read-only: a CP choice for writes, which gives up editing during a partition to keep the single total order and the rule checks of ADR-02. An AP path, offline editing on the CRDT, would have to keep unacknowledged operations across sessions and show conflicts to the users. On a node failure or a partition the StatefulSet recreates the pod only once the old one is confirmed terminated: safety, never two relays for one page, wins over liveness, and recovery can then pass the 60 s of QA-04. ADR-10 weighs the ways to a more available relay. The PostgreSQL of Editing, Kafka on one broker with replication factor 1 and the one replica of the gateway remain single points of failure, and replicas on one host fail with it ([Future works](conclusions.html#future-works)).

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

- **`openapi.yaml`** is in OpenAPI 3.1. The client API is under `/v1/`, and the gateway forwards it with the identity of the signed-in user in `X-User-Id` (ADR-09). The queries for other services are under `/internal/v1/` and take the user as a parameter; the gateway never forwards them, so a client cannot ask, for instance, which user an email address belongs to. The version in the path is the major one, raised only by a change that is not compatible. Errors are answered as `application/problem+json` (RFC 9457), and a status code means the same in every service: 400, a request that does not match its schema; 403, a member whose role does not allow the command; 404, something that does not exist, and equally a workspace the user is not a member of, so that a non-member cannot tell the two apart (QA-06); 409, a command the rules of the aggregate refuse in its present state, such as removing the last Admin; 422, a well-formed request that names something another service does not know, such as an email address no user is registered with; 503, a required service did not answer or the page tree is temporarily incomplete ([fail closed](#dependencies-at-run-time)).
- **`asyncapi.yaml`** is in AsyncAPI 3.0, with one channel: a Kafka topic named after the context (`account`, `membership`) that carries all its events. Kafka keeps the order only within a partition of one topic, so the events of one aggregate, of whatever type, stay in order only if they share the topic as well as the key: Member Joined and Member Removed for the same workspace, for instance. Each message is the envelope with its `type` and `version` fixed and the schema of its body as `data`.
- **`events/<event>.v<version>.json`** holds the JSON Schema of the body of one version of an event, the file from which Go and TypeScript generate their types. A new version is a new file next to the old one. The envelope has one type in each runtime, in its chassis.
- **`contracts/<consumer>/`** holds the examples of each consumer ([Contract tests](implementation.html#contract-tests)).

The protocol between the client and Editing is not one of these contracts: both import it from the same package as the CRDT, and they are upgraded together (ADR-01, ADR-04). The operations in the session log are the exception, because they outlive the version that wrote them: each one carries the version of the protocol, so that the older ones can still be replayed (ADR-02).
