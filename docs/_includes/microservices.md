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
| Responsibility | Identities, profiles and workspaces (US-01, US-02) |
| Client API | Register, Sign in and Sign out, read profiles, change name, create, open, rename and delete workspaces |
| Answers | User ID by email for Membership, workspace names and a user's main workspace for the [directory](#api-composition) |
| Asks | Membership for roles and for the users who share a workspace with the reader |
| Publishes | Workspace Created and Workspace Deleted |
| Consumes | Member Removed, Member Left and Workspace Membership Deleted to clear a lost main workspace |
| Owns | Users, credentials, failed sign-ins (QA-07) and workspace records |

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

The gateway builds the *Workspace directory* on demand for `GET /v1/directory` (US-02). One request gives the client both the workspaces it can open and the invitations it can act on.

1. The gateway asks Membership for memberships and pending invitations using the [authenticated user ID](#adr-09-the-sign-in-token-is-a-jwt-signed-with-ed25519-in-an-httponly-cookie). Each entry carries a workspace ID and a role.
2. It asks Account for names in batches of up to 100 IDs across both lists. Only users with memberships need a main workspace lookup. An unknown user in Account has no main workspace.
3. It joins by workspace ID, omitting deleted workspaces whose names Account no longer returns. Only a membership can be marked as main. Invitations carry the authenticated user's ID as invitee.

The gateway stores no copy. If a required query fails, it returns 503. Filtering the join keeps a deleted workspace out of the directory even before Membership processes the deletion.

### State and scaling

Account, Membership, Discussion and Notification each run as a Kubernetes Deployment with one replica and a dedicated, unreplicated PostgreSQL server ([ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own)). They can scale by adding interchangeable replicas (X-axis scaling). Callers use the Service's DNS name and Kubernetes selects a ready replica (server-side discovery).

Account, Membership and Discussion each store outgoing events in an outbox. A database lock lets only one replica publish from each outbox at a time (ADR-05). Notification publishes no events. Kafka routes events for the same aggregate to one partition in order. Only one replica per consumer group reads that partition at a time.

[Editing](implementation.html#editing-service) uses one consumer group per topic so a slow handler for Account or Editing events cannot stall Membership updates. Revocations and page deletions can affect sessions on any instance. The consumer uses PostgreSQL `NOTIFY` to alert all listening instances after commit.

**Routing by page.** Editing partitions sessions by page ID (Z-axis scaling). For each open page, one instance keeps the collaborator list and block tree replica and relays all edits (ADR-01). The gateway and Editing compute `FNV-1a(P) mod N` from the lowercase page ID `P` and instance count `N`. The gateway forwards the WebSocket to that StatefulSet pod's stable DNS name without looking up an assignment ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)).

Each instance handles about `1/N` of the pages. A single busy page can still overload one pod. Changing `N` remaps pages, so we stop Editing first. On Kubernetes (`N = 2`), a crash leaves the other instance's pages writable. In Compose (QA-08), all pages become read-only while the sole instance restarts.

The instances share [one database](#editing-1). The headless Service resolves to all ready instances, so any of them can handle REST requests for page metadata, the page tree, exports and Discussion's workspace lookup. The tree still loads when one of the two instances fails.

**One relay per page.** Two relays could put the same edits in different orders. Three safeguards keep a single order.

1. The StatefulSet waits for the old pod to terminate before replacing it.
2. On `Join session`, each instance checks whether it owns the requested page. If it does not, it closes the connection with `4503` before querying PostgreSQL.
3. PostgreSQL rejects duplicate log positions (`seq`) and snapshot updates based on an outdated `seq`. Editing never acknowledges a failed append.

After a crash, the instance restarts with the same identity. It replays only its own pages with log entries beyond the latest snapshot (ADR-02). If replay fails for one page, Editing retries on the next join without delaying other pages. The [QA-04 test](implementation.html#chaos-test-of-editing) checks that all acknowledged edits survive and every affected editor receives an acknowledgement for a new edit within 60 s of the crash.

**Detecting a lost connection.** A process crash closes TCP connections and triggers reconnection. A node failure or network partition can leave a socket open but silent. Both endpoints use heartbeats because an acknowledgement timeout would miss failures for readers who send no edits. Heartbeats also keep proxies from closing idle connections and let Editing remove disconnected collaborators.

The client normally detects a silent connection within about 15 s ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)). After five minutes in the background, Chrome can delay detection beyond a minute. During reconnection the page is read-only. Randomized backoff spreads retries over time. Even if a slow response triggers an unnecessary reconnection, Editing records each edit only once ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).

**Fault model and CAP trade-off.** We account for crashes of Editing, PostgreSQL or Kafka, omissions (lost WebSocket messages or database commit replies) and timing failures (late responses). Failures may be transient, intermittent or permanent. We exclude Byzantine failures because the services run in a controlled cluster. The greatest risks are a crash of Editing's database and two relays serving the same page.

During a partition we favour consistency over availability for writes (CP). A page whose relay is unreachable becomes read-only, preserving the log order and the checks in ADR-02. Allowing offline edits (AP) would require clients to retain unacknowledged operations across sessions and show users any conflicts ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)). Waiting for confirmation that the old pod has stopped can push recovery past the 60 s target of QA-04 after a node failure or partition. ADR-10 discusses alternative relay designs.

Each PostgreSQL server, the single Kafka broker (replication factor 1) and the sole gateway are single points of failure. Both Editing instances also fail if their shared host goes down. [Future works](conclusions.html#future-works) describes how to distribute them across hosts.

### Contracts

Each provider keeps its specifications in `api/`. Consumers generate types from those specifications and keep [examples](implementation.html#contract-tests) in the provider's `api/contracts/<consumer>/`. This lets CI test a change against the consumers that depend on it. [ADR-08](#adr-08-contracts-are-json-schema-with-no-schema-registry) explains the choice of JSON Schema.

**HTTP.** `openapi.yaml` (OpenAPI 3.1) describes the client API under `/v1/` and service queries under `/internal/v1/`. The gateway supplies `X-User-Id` on authenticated requests and never exposes internal queries such as the lookup by email. Errors use `application/problem+json` (RFC 9457).

| Status | Meaning |
|---|---|
| 400 | Invalid request |
| 403 | The member's role does not allow the action |
| 404 | Missing resource or a workspace the caller cannot access (QA-06) |
| 409 | Conflict with the current state, such as removing the last Admin |
| 422 | Valid request referring to an unknown value, such as an unregistered invitee |
| 503 | Required service unavailable or page tree temporarily incomplete |

**Kafka.** Each publisher's `asyncapi.yaml` (AsyncAPI 3.0) describes one topic named after its context. All events for an aggregate share a topic and key so they reach the same partition. For example, Member Joined and Member Removed for a workspace must retain their order.

The shared `api/envelope.schema.json` defines the event ID (`eventId`), the body schema (`type` and `version`), the Kafka key (`aggregateId`), the UTC timestamp (`occurredAt`) and the body (`data`). Each `events/<event>.v<version>.json` describes the values consumers need, including the aggregate ID under its domain name, such as `workspaceId`.

**Redelivery.** Consumers select a handler by topic, type and version, then check `eventId` before applying the event. They record completion before committing the offset. Most handlers commit the change and the ID together. The [page deletion cascade](#event-delivery) commits its steps separately, so each step must tolerate repetition.

**Evolution.** Consumers ignore unknown optional fields. A change to a field's name, type or meaning, or its removal, calls for a new version. Publish both event versions until consumers migrate. HTTP uses a major version in the path. The client and Editing upgrade their shared [document protocol](implementation.html#crdt-package) together, but persisted operations carry their version so Editing can replay older logs.
