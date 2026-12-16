## Architecture Decision Records

For each architecturally significant decision we record the Title, Status, Context, Decision, Consequences and Compliance. A record stays *Proposed* until it is reviewed, and is never edited once *Accepted*: a later decision supersedes it, in whole or in part, and the Status of the older record is the only part that changes, to point to it.

### ADR-01: Replicas merge concurrent edits with our own CRDT, Editing relays the operations

**Status:** Accepted. Its join of blocks is superseded by [ADR-11](#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before), which also extends its Compliance to blocks that are not neighbours in the sequence. [ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go) settles the runtimes, and [ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing) how a page reaches its instance and what happens when that instance fails, with no automatic failover.

**Context.** Pages are edited together in real time (US-08). Concurrent edits must converge
without dropping an acknowledged one (QA-05), the local render must stay within 50 ms (QA-01),
an acknowledged edit must reach the other collaborators within 300 ms (QA-02), and a new block
type must not touch synchronization or persistence (QA-09). The merge of
concurrent edits is a concern of the core subdomain, so it is worth owning. The decision answers
[PP-01](analysis.html#open-pain-points): are concurrent edits ordered and merged by a central
sequencer in Editing, or do replicas merge on their own? The alternatives were:

- operational transformation, with Editing as the central sequencer;
- Yjs, with any editor, including the collaboration built into BlockNote;
- a CRDT of ours that every replica runs, with Editing as the relay of the operations.

Operational transformation needs a transformation for every pair of kinds of operation: text against text, text against a block inserted, moved or deleted, a move against a move, and so on. Each new kind of operation adds a transformation against every existing one, and each pair must be proved correct on its own. A move in a tree is a known hard case for it. A CRDT defines each operation so that it commutes with the others. We test the CRDT module for convergence in isolation and use an existing algorithm for moves in a tree.

Yjs works against the domain model. A Yjs update is an encoded change of its own types, XML
elements and text, not an operation of the domain: to check a rule Editing would have to decode
each update and apply it to a copy of the page, and the domain events would be derived from
those low-level changes. Yjs has no move for an element, so a move is a deletion plus an
insertion: two concurrent moves of the same block can leave two copies of it, and nesting a
block is a move too, so what a collaborator types in it meanwhile goes with the deleted copy.
Yjs does not define when an edit is acknowledged. And the merge, a concern of the core
subdomain, would be left to a generic library.

Our CRDT also has to move text between blocks. Dividing a block in two (Enter) and joining a block to the one before (Backspace at its start) move characters from one block to another. With a sequence of characters for each block, the moved text would be deleted from one sequence and copied into the other as new characters, while an operation that a collaborator makes meanwhile on that text would still target the old ones: an insertion would end up in the block that keeps the first part, a deletion would be undone by the copy, two divisions of the same block at once would duplicate the text between them, and an edit in a block joined at the same time would be lost. Every replica would converge, but those edits would be discarded or misplaced without anyone being told, against QA-05.

**Decision.** We will synchronize the replicas with a CRDT of ours. This settles PP-01:

- every replica merges concurrent operations on its own, with our CRDT;
- Editing is the one relay of the operations of a page: it checks each operation, stores it,
  acknowledges it to its author and relays it to the other collaborators;
- the CRDT is a module with no dependency on any editor: one sequence of characters for the text of the whole page, with the styles as marks over its characters, and a tree of blocks with a move operation;
- every block has a marker in the sequence, and a character belongs to the block of the nearest marker before it. A marker only says which block its characters belong to: where a block is, and under which parent, is decided by the tree alone, so moving or nesting a block touches neither its marker nor its characters. Blocks inserted at the same place in the tree at the same time are ordered as their markers are in the sequence, so two divisions of the same block keep the order of its text;
- dividing a block (Enter) inserts the marker of a new block after the character where it is divided, and the new block in the tree right after the divided one. No character is copied: the second part keeps its own characters, and an edit made meanwhile on them stays with them. A line break inside a block (Shift+Enter) is a character, not a marker;
- joining a block to the one before removes its marker and takes the block out of the tree, so its characters belong to the block of the previous marker, again with no copy. That is the block before it as long as the two are neighbours in the sequence too (see the bad side below);
- deleting a block deletes its characters and takes it out of the tree, but keeps its marker, so a character typed in it meanwhile stays in the deleted block instead of moving to the one before;
- the editor of the client is only an adapter: it turns the changes of the editor into
  operations and applies the remote ones. The choice of the editor is a design choice behind
  the adapter, described in [Editing client](implementation.html#editing-client).

A prototype confirmed the approach. Ten clients typed in the same block, the cursor and the selection held under remote edits, every client converged, and the local render stayed well within QA-01. That prototype edited a single block. Three later ones, with BlockNote, Slate and plain ProseMirror behind the same operations, also kept two clients in step while blocks were divided, joined and nested, and while each client undid its own edits only. Those prototypes divided and joined blocks by copying their text; the markers of the sequence of the page are not prototyped yet.

**Consequences.** On the good side:

- The commands of the [Page Block Tree](#page-block-tree) stay commands. Editing refuses an
  operation that breaks a rule, for example a page block that changes type, together with the
  later operations of the same author that build on it, and the author reverts them before any
  other replica sees them. Block Inserted, Block Moved and Block Deleted
  come from the operations.
- The tree of blocks has its own move, so two concurrent moves can neither duplicate a block nor
  nest one under itself. Nesting a block moves it without touching its text, so what a
  collaborator types in it meanwhile stays.
- Dividing and joining a block copy no character, so an edit made meanwhile on its text keeps its effect, and two divisions of the same block at once leave every character in one block only (QA-05).
- Editing defines when an edit is acknowledged. It can append each operation to a durable log
  before acknowledging it, as QA-01 and QA-04 ask, and that log is the Event Sourcing of
  Editing. The log itself is settled in
  [ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log).
- The merge of concurrent edits, part of the core subdomain, is our own code.
- There is no Yjs server to run, and nothing keeps editing while disconnected: the editor
  becomes read-only when the connection drops, as the
  [scope](analysis.html#out-of-scope-for-now-1) requires.

On the bad side, each to be settled before or while Editing is built:

- **More to build:** the styles as marks, the markers of the blocks in the sequence of the page, the tree of blocks with its move, a snapshot for a collaborator who joins late, which Editing builds from the last snapshot of the page and the log after it, reconnection and the resending of unacknowledged operations, which the session of the client now does ([Editing client](implementation.html#editing-client)), on every page, the root page included, whose id the client reads from the page tree.
- **Presence (US-08)** is part of our own protocol, with no Yjs awareness to rely on.
- **Joining two blocks that are not neighbours in the sequence is still to be settled.** Once a block has been moved or nested, the block before it in the tree may not own the marker before its own, and removing its marker would give its characters to that other block: such a join needs an operation of its own. What a join does to the blocks nested in the joined one, and to the comment threads anchored to it, is still to be settled too.
- **One sequence holds the text of the whole page**, so finding a character and the block it belongs to needs an index over the sequence, as a long page already does ([CRDT package](implementation.html#crdt-package)).
- **QA-09 holds only while the operations stay generic:** insert a block of any type with its
  properties, set a property, edit text. A block type that needs an operation of its own breaks
  it.
- **One instance of Editing relays a page at a time.** Through a single relay every
  collaborator gets the operations of a page in an order that respects what each one builds on,
  as the CRDT needs. With several instances, every operation of a page must reach the same one,
  and the page moves to another when that instance fails (QA-04). How a page reaches its
  instance is still to be settled.
- **The CRDT runs on both sides.** Editing applies the operations to the Page Block Tree, so it
  runs the CRDT module as the client does: either Editing shares the runtime of the client, or
  the module is written twice and both versions pass the same tests. The runtimes are still to
  be settled.
- **Coupling between client and Editing.** Both share the protocol of the operations and the
  block schema, so they are upgraded together.
- **The adapter is the fragile part.** It derives the operations from the editor, which is
  described with its risks in [Editing client](implementation.html#editing-client).

**Compliance.**

- The test of QA-05, over 1 000 randomized interleavings, runs on the CRDT module alone. It includes concurrent moves of the same block, moves that would create a cycle, edits concurrent with a move, and blocks divided and joined while other edits insert, delete and style their text. Besides convergence, it checks that every character inserted, never deleted and not in a deleted block appears exactly once, and that no deleted character appears. Until the join of blocks that are not neighbours in the sequence is settled, the test joins only neighbours.
- A fitness function checks that only the adapter of the client imports the editor library or
  ProseMirror, and never the CRDT module or the domain of Editing.

Deterministic tests on the CRDT module check that an insertion, a deletion or a style concurrent with dividing or joining a block keeps its effect on the same characters, and pin down the outcomes below, which follow from the rules of the Decision. In each row Alice and Bob start from the blocks shown, act at the same time, and every replica ends with the last column. Blocks listed together are neighbours in the sequence, as after typing one after the other.

| Blocks | Alice | Bob | Every replica |
|---|---|---|---|
| "Hello world" | Divides it before "world" | Types "X" right before "world" | "X" at the end of the first block or at the start of the second, the same on every replica |
| "Hello world" | Divides it before "world" | Divides it before "world" too | "Hello ", an empty block and "world" |
| "one two three" | Divides it before "two" | Divides it before "three" | "one ", "two " and "three" |
| "Hello", "big world" | Joins "big world" to "Hello" | Divides "big world" before "world" | "Hellobig " and "world" |
| "a", "b", "c" | Joins "b" to "a" | Joins "c" to "b" | "abc" |
| "Hello", "world" | Joins "world" to "Hello" | Deletes the block "world" | "Hello" |
| "Hello", "world" | Deletes the block "world" | Types "!" at the end of "world" | "Hello" |

### ADR-02: Editing acknowledges an operation once it is in a durable log

**Status:** Accepted.

**Context.** [ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)
makes Editing the one relay of the operations of a page, so Editing decides when an edit counts
as acknowledged. Three scenarios depend on that moment: QA-01 times the server acknowledgement
and asks for the character to be durably persisted, QA-04 asks that every acknowledged edit
survives a crash of Editing, and QA-05 that none is silently discarded. The session takes an
operation and hands it to the Page Block Tree, which checks it and applies it.
The alternatives were:

- acknowledge after the merge, and apply the operation to the tree asynchronously;
- acknowledge after the operation is applied to the tree and the tree is saved;
- acknowledge after the operation is appended to a durable log of the session, with the tree updated in memory and saved later.

Acknowledging after the merge breaks QA-04: a crash between the ack and the store loses an
acknowledged edit, and the SLI of QA-01 would time less than the real path. Saving the tree
before every ack is durable, but it puts a whole write of the tree on the path of every
keystroke, against the 500 ms (p95) of QA-01.

**Decision.** We will acknowledge an operation only once it is appended to a durable log:

- Editing checks the operation and applies it to the page block tree in one step, appends it to the log of the session of its page, and only then acknowledges it to its author and relays it to the other collaborators; when the append fails, Editing discards the tree in memory and rebuilds it from the log. An insertion of a page block also waits, after the append, for its sub-page to be stored, so that whoever learns of the page block can open its sub-page ([Page](#page));
- the log is the Event Sourcing of Editing: after a restart Editing replays it onto the tree
  from the last snapshot;
- the instant of the ack is when Editing sends it, once the append has committed, and the relays to the other collaborators leave at that same instant: there the interval of QA-01 ends and the one of QA-02 starts. Taking instead the instant the author receives it would start QA-02 on the client of the author, which gets the ack in no fixed order with the others getting the relays. Since the clocks of the clients and of Editing differ, each interval is timed on one clock, in a way that errs on the long side ([Observability](#observability));
- the ack names the operation by its identity and gives its sequence number in the log. A replica that reconnects, after its connection drops or Editing crashes, submits again the operations it has no ack for, and Editing acknowledges again, without appending it twice, one that is already in the log, provided it is the same operation, and closes the connection as malformed otherwise (QA-04). The failure detection and backoff thresholds that bound that reconnection sit in [ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing).

**Consequences.** On the good side:

- One append per operation is the cheapest durable write, so the ack stays within QA-01. An insertion of a page block adds a lookup and an insertion of its sub-page before its ack; the characters that QA-01 times never wait for them.
- No acknowledged edit is lost in a crash (QA-04): what the tree misses is still in the log.
- Replaying the same order of operations keeps every replica converging (QA-05).
- The log also feeds the snapshot for a collaborator who joins late, one of the bad sides of
  ADR-01.

On the bad side:

- The log grows with every keystroke: it needs snapshots of the tree and a compaction of the
  operations before them.
- The tree lags behind the log for a moment, so anything that reads the stored tree may miss the last operations. The page open of QA-03 misses none of them: the answer to Join session carries the last snapshot of the tree and then the operations of the log after it, up to the sequence number it gives, and the operations after that follow in the order of the log ([Components and Connectors](#components-and-connectors)).
- The store of the log must make an append durable before it returns, and refuse an append whose sequence number is not the next one of its page, so that two instances of Editing can never both extend the log of the same page. [ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own) chooses it and meets both.
- The operations in the log outlive the version of the protocol that wrote them: a change to the
  operations needs a version on each one and a way to replay the older ones.

**Compliance.**

- The chaos test of QA-04 kills Editing under load and checks that every acknowledged operation
  is in the page after the restart.
- The SLI of QA-01 is measured from the keystroke to the arrival of the ack, and a test of the application service holds back the commit of an append and checks that no ack leaves before it, so an ack sent before the append shows up as a broken test, not as a better number.

### ADR-03: Editing keeps a local copy of the roles, Account and Discussion ask Membership

**Status:** Accepted.

**Context.** Membership is the one writer of the roles and of who is a member, but three other contexts check them on their own commands, as the [Roles](#roles) table shows: Account lets only an Admin rename or delete a workspace, opens only workspaces the user belongs to and shows the profile of a user only to those who share a workspace with them, Editing lets a Viewer read but not change the content and reserves exports for Admins, and Discussion lets only members post, resolve and be mentioned. The [Context Map](#context-map) says *what* each of them gets from Membership; this record settles *how* it reaches them, which is [PP-04](analysis.html#open-pain-points). Notification is not part of it: it reacts to Member Invited and never checks a role or a membership.

The three contexts differ in what is at stake. Editing checks the role on every edit, on the path that QA-01 bounds at 500 ms (p95) from the edit to the ack, and inside a session that stays open for as long as the page is edited. Account checks it on renaming and deleting a workspace, rare commands that cannot be undone, and on opening one, where it only decides whether to save it as the main workspace. Discussion checks it on a comment, where a few milliseconds more change nothing. QA-06 asks that every request of a non-member or a Viewer is denied. The alternatives were:

- **a local copy of the roles**, kept by each context from the events of Membership (Member
  Joined, Member Role Changed, Member Removed, Member Left, Workspace Membership Deleted): a CQRS
  view of Membership's data inside the context that reads it, also called Event-Carried State
  Transfer;
- **a synchronous query to Membership** on every command that needs the role;
- **the roles in a JWT** issued at sign-in, which each service verifies on its own;
- **the local copy, with a query to Membership when the copy has no row** for the user and the
  workspace.

The local copy costs nothing on the path of an edit and keeps Editing working while Membership is
down, but a removed member keeps acting until the event arrives, and a member who has just joined
is refused until it arrives. The query is always up to date, but it puts a call to another
service before every ack, and when Membership is down nothing can be checked, so nothing is
allowed. A JWT is checked at no cost, but it cannot be revoked before it expires, it would carry
a role for every workspace of the user, and whoever issues it at sign-in would have to know the
roles of Membership, adding a dependency to Account and Membership, already the tightest pair of
the map.

**Decision.** Each context reads the roles in the way that fits its commands:

- **Editing keeps a local copy for page access.** Membership events update the table `(UserId, WorkspaceId) → read | change`. If a row is missing, `AccessLookupService` asks Membership once for that check. Only events write the table, so a late answer cannot undo a removal. The adapter denies access when Membership fails to answer and briefly caches negative replies to limit repeated probes (QA-06).
- **Editing asks Membership on every export.** The copy gives an Admin and an Editor the same access to page content. An export is infrequent and covers the whole workspace, so we check the current role before reading the tree, even if a cached denial exists. Only an Admin may proceed. If Membership is unavailable, the export fails. A role change after this check applies to the next request.
- **Editing removes a removed member from the open sessions.** On Member Removed, Member Left and Workspace Membership Deleted a policy makes the user leave the sessions of the workspace, so they stop receiving the operations of its pages. A change to Viewer needs no policy: the next edit is checked against the table and refused. The consumer group of Editing gives each event to one instance, while the sessions of a workspace are spread over all of them ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)), so the transaction that deletes the row also sends a `NOTIFY` of PostgreSQL, which every instance that listens receives once it commits. A user made to leave before the commit could join again with the row still in the table, and no later event would make them leave.
- **Account asks Membership** whether the user is an Admin before renaming or deleting a workspace, and whether the user is a member before opening a workspace and saving it as main. If Membership does not answer, the command is refused and the saved main workspace stays unchanged. Before it gives the profiles of other users, Account asks Membership which of them share a workspace with the reader; if Membership does not answer, the reader gets only their own profile. Account listens to Member Removed, Member Left and Workspace Membership Deleted to clear a main workspace the user has lost.
- **Discussion asks Membership** whether the author, every user mentioned and whoever resolves
  are members, in one query per command for all of them. If Membership does not answer, the
  command is refused. Discussion no longer listens to the events of Membership.
- **For these command checks, Membership's open-host service answers two queries**, in the same published language as its events: the role of a user in a workspace, and which of a set of users are members of a workspace. For a workspace that does not exist it answers as for one the user is not a member of, so the query leaks nothing (QA-06).
- The sign-in token carries only the identity of the user, never a role.

This settles PP-04.

**Consequences.** On the good side:

- The check on an edit is a local read, so QA-01 keeps its whole budget for the append of
  [ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log), and Editing
  keeps accepting edits while Membership is down.
- A member who has just joined is not refused by Editing, and a new instance of Editing answers
  while its table is still being rebuilt from the events.
- Renaming, deleting and exporting a workspace check the current role. A demoted Admin cannot start another export even if the change has yet to reach Editing.
- Discussion has no copy to keep, no consumer and nothing to rebuild.
- The domain of Editing, Account and Discussion does not change: `AccessLookupService` and
  `MembershipLookupService` are ports, and the choice is in their adapters.

On the bad side:

- **Editing is eventually consistent with Membership.** Between Member Removed and the moment Editing applies it, a removed member can still edit and still receives the operations of the session; between Member Role Changed and its event, a member demoted to Viewer can still edit. The window is the lag of the events, including their wait in the outbox of Membership ([ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling)), bounded by the response measure added to QA-06.
- **Account and Discussion depend on Membership at run time.** When it is down, no workspace can be renamed or deleted, opening one leaves the main workspace as it was, the client shows the other users by the start of their identity instead of their name, and no comment can be posted. Account and Membership already depend on each other through events; now each one also calls the other (Membership asks Account for the user registered with an email address), so each one's availability depends on the other's.
- Exports depend on Membership even when Editing can still accept edits. If Membership is down, no export can start. The export bypasses the denial cache, so each repeated request by a non-member costs a role query while the circuit is closed.
- Editing has two adapters behind one port, the table and the query, both to be tested.
- A notification sent while the connection on which an instance listens is down, or no longer answers, is lost. When the connection comes back, the instance reads again the role of every user with a page open there, so a lost notification delays the exit until then.
- While a new instance of Editing rebuilds its table, every check falls back to Membership, so a
  restart under load moves that load onto Membership for a moment.
- Membership's queries are part of its published language: changing them is a change of its
  contract, versioned like its events.

**Compliance.**

- An integration test of each adapter checks that a denied, an unreachable and a slow Membership all end in a refused command.
- The export tests check a demotion between requests, an unverifiable role and the refusal of an Editor and a Viewer. The authorization matrix compares a non-member's answer with that for a missing workspace.
- The security test of QA-06 removes a member while they are editing, demotes another to Viewer,
  and checks that Editing refuses their edits and drops the removed one from the session within
  the bound of QA-06.
- A test against PostgreSQL keeps the transaction of a revocation open and checks that the user leaves the sessions of two instances only once it commits, and leaves the sessions of an instance whose connection dropped meanwhile once it connects again.
- The SLI of QA-01 is measured with the table of the roles in place, so a call to Membership on
  the path of an edit shows up as a slower ack.
- A fitness function checks that in Editing only the Kafka consumer of the events of Membership names them, so they reach the copy of the roles behind `AccessLookupService` only through its anticorruption layer, and that Discussion consumes none of them.

### ADR-04: Editing runs on Node.js with the CRDT of the client, the other services on Go

**Status:** Accepted.

**Context.** The backend services are written in Go, the client in TypeScript with React. [ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations) runs our CRDT on both sides, in the client and in Editing, the real-time service of US-08, and leaves open whether Editing shares the runtime of the client or has a second implementation of the module that passes the same tests. With two implementations, QA-05 would rest on two pieces of code that must agree on every operation, and any difference between them would make the client and Editing diverge on the same page.

**Decision.** We will assign the runtimes as follows:

- Account, Membership, Discussion and Notification are written in Go.
- Editing is written in TypeScript and runs on Node.js. It holds the WebSocket of every open page and relays its operations (ADR-01).
- The CRDT is one TypeScript package, with no dependency on the browser, on Node.js or on any editor. The client and Editing both import it. The protocol of the operations and the block schema are shared the same way.
- The client is written in TypeScript with React.
- The API gateway is written in Go too, on the same chassis as the four Go services ([ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries)).
- Every service is built into its own container image, so the deployment handles a Go service and a Node.js one the same way.

This settles the runtimes left open by ADR-01.

**Consequences.** On the good side:

- The CRDT is written once. The convergence test of QA-05 runs on the package both sides import, so it covers Editing as well as the client.
- The client and Editing are upgraded together (ADR-01). With the protocol and the block schema as shared types, a change on one side that the other does not follow fails the type check.
- A Go service compiles to one static binary, so its image is small and carries no runtime.

On the bad side:

- Each language has its own build, tests, linter and image, so the CI has jobs for both, and the team works in two languages.
- The events cross languages: Editing publishes and consumes them in TypeScript, the other services in Go. Each published language needs a schema from which both sides generate their types, in the format of [ADR-08](#adr-08-contracts-are-json-schema-with-no-schema-registry). Without it, a field renamed on one side breaks the other only at run time.
- The skeleton of a service exists twice, in Go and in TypeScript: the hexagonal structure, `/health` and `/metrics`, the Kafka consumer that ignores a repeated event, the migrations of QA-08. ADR-07 reduces it to a thin chassis per runtime, assembled from libraries.

**Compliance.**

- A fitness function checks that the client and Editing import the CRDT only from the shared package.
- The CI builds, tests and packages each service in its own runtime, and `success` collects the jobs of both.
- A contract test of each event checks that a consumer in one language reads what a producer in the other writes, against the shared schema.
- The SLI of QA-01 is also measured while Editing takes a snapshot, so a task that blocks the thread shows up as a slower ack.

### ADR-05: Go publishers use a Transactional Outbox with polling

**Status:** Accepted.

**Context.** Account, Membership and Discussion are the Go services that both change their own state and publish events on Kafka ([Decomposition](#decomposition), [Contracts](#contracts)). The two writes are in separate systems, and a service can stop between them. A lost Member Removed leaves a removed member able to edit, against QA-06; a lost Workspace Deleted leaves the membership and the pages of the workspace in place; a lost Comment Posted never notifies the mentioned users (US-10). The alternatives were:

- publish before the commit;
- publish after the commit;
- a transaction across the database and Kafka;
- a Transactional Outbox: the event written into a table of the same database, in the same transaction as the state, and published by a process that polls the table;
- the same outbox, published by reading the transaction log of the database (change data capture), with a connector such as Debezium on Kafka Connect.

Publishing before the commit can announce a change that is rolled back. Publishing directly after the commit avoids that, but can lose the event if the service stops before Kafka acknowledges it. Kafka transactions alone do not make the database commit and the publication atomic. The outbox closes that gap by storing the event with the state. Polling uses the service's database and Kafka client; change data capture would also add Kafka Connect and a connector to the deployment.

**Decision.** Account, Membership and Discussion will each use a Transactional Outbox with a Polling Publisher:

- The transaction that changes the aggregate also inserts its outgoing events, with their stable identifiers and payloads, into an outbox in the same database. This applies to client commands and to policies triggered by incoming events. For a consumed event, the record that it was applied is part of that transaction too; its Kafka offset is committed only afterwards.
- A background task in the service polls committed, pending rows, publishes them on Kafka and marks each one as sent only after Kafka acknowledges it. Pending rows survive restarts and Kafka outages; sent rows are cleaned up afterwards. The task is an infrastructure adapter, not another service.
- Changes to the same aggregate are serialized in their database transactions, including the insertion into the outbox. The publisher preserves that order and does not pass an unacknowledged event with a later one of the same aggregate. A database lock allows only one publisher per service to be active across its replicas; another replica takes over when the lock is released after a failure.
- An event can be published again if the publisher stops after Kafka acknowledges it but before the row is marked as sent. It keeps the same identifier, and the idempotent consumers of [Contracts](#contracts) ignore the duplicate.
- Notification has no outbox because it publishes no events. Editing is excluded: it still publishes directly after the operation is in its session log ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)) and applied to the Page Block Tree, retrying from memory until Kafka acknowledges it. A Page Deleted that a policy of Editing publishes while it handles an event, as on Workspace Deleted or on the Page Deleted of the parent page, goes out instead before that event is recorded as applied, once Kafka has acknowledged it: if Editing stops in between, the event is delivered again and the policy runs again, so Page Deleted can be repeated but not lost.
- The library that realizes the outbox and its publisher, the Forwarder of Watermill, is chosen in [ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries).

**Consequences.** On the good side:

- A committed change in Account, Membership or Discussion cannot lose its outgoing event merely because the service restarts. A rolled-back change publishes nothing.
- Commands in those services do not wait for Kafka: an outage leaves events in the database until publication resumes.
- No new deployment component is needed, and the event contracts and idempotent consumers stay the same.

On the bad side:

- Each of the three services needs a table and migration, the publisher, its lock and cleanup. A long Kafka outage grows the pending rows; their count and oldest age must be monitored.
- Polling adds latency. Its interval and the backlog must fit the 1 s (p99) revocation bound of QA-06 in normal operation; durable publication alone cannot guarantee that bound during an outage.
- Editing can still lose Page Deleted or Block Deleted if it stops before Kafka acknowledges them. The session log protects acknowledged edits, not the delivery of those events: Discussion can retain orphan threads, including after the chaos test of QA-04. Cascades through Editing that start from an edit retain that limit; the one from Workspace Deleted does not, since its Page Deleted goes out inside the transaction of the event, and neither do the levels below a deleted page, since the Page Deleted of each sub-page goes out before that of its parent is recorded as applied.

**Compliance.**

- For each of the three services, a failed transaction leaves neither the state change nor an outbox row, and publishes no event.
- A test stops Kafka, commits a command, restarts the service and then Kafka, and checks that the pending event arrives.
- A test stops the publisher after Kafka acknowledges an event but before it is marked as sent; after restart, the duplicate changes nothing in the consumer.
- Concurrent commands and competing publishers are tested for publication in transaction order within each aggregate and takeover after the active publisher stops.
- A repeated incoming event changes the state and enqueues its outgoing events only once, including when the consumer restarts before committing its offset.
- The security test of QA-06 measures from the change in Membership to its application in Editing, including the wait in the outbox.

### ADR-06: Each service keeps its data in a PostgreSQL server of its own

**Status:** Accepted.

**Context.** Every service owns its store, and no other service reads or migrates it (Database-per-Service, [Repository view](#components-and-connectors)). Three records ask something of those stores. [ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log) leaves the store of the session log of Editing to choose, with two requirements: an append is durable before it returns, and an append whose sequence number is not the next one of its page is refused. [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling) needs the change of an aggregate and its outbox row in one transaction in Account, Membership and Discussion. [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) keeps a copy of the roles in Editing. Two scenarios bound the choice: QA-08 installs the whole system on a clean host, with the schema migrations run automatically and no manual database step, and QA-01 allows 500 ms (p95) from an edit to its ack, which includes the append. The alternatives were:

- a dedicated event store for the session log, such as EventStoreDB (now KurrentDB), next to the database of the other stores;
- Kafka as the session log;
- a database of a different technology for each service;
- PostgreSQL for every store, the session log included.

An event store has the append the log needs: it takes the version the stream is expected to have and refuses the append otherwise. But it is a second engine to install, configure, back up and migrate next to the one of the other services, for a single store. Kafka is already deployed, but it has no append conditional on the expected sequence number, so it cannot refuse the append of an instance that fell behind. A different database for each service adds technologies that QA-08 must install, migrate and back up.

**Decision.** We will keep every store in PostgreSQL, with one server for each service:

- Account, Membership, Editing, Discussion and Notification each have their own PostgreSQL server, holding the schema of that service only, with no replica. The API gateway has no database.
- The session log of Editing is a table with the primary key `(page_id, seq)`. An append is an `INSERT` in a transaction that commits before Editing acknowledges the operation; an `INSERT` with a `seq` already used violates the key, and that is the refused append of ADR-02 and of [State and scaling](#state-and-scaling).
- The session log, the snapshots, the pages, the numbered replicas of each page with their users ([CRDT package](implementation.html#crdt-package)) and the copy of the roles are all in the one server of Editing. The Log store and Database adapters of [Hexagonal Architecture](#hexagonal-architecture) implement two different ports on the same database.
- Each service migrates its own schema when it starts, under a PostgreSQL advisory lock, so that two instances starting together never run the same migration twice. The Go services use goose, with the migrations embedded in the binary; Editing uses node-pg-migrate.

This settles the store of the log that ADR-02 left open.

**Consequences.** On the good side:

- One database engine to install, configure and back up for all the services, and a fresh install creates every schema with no manual step (QA-08).
- The primary key alone meets both requirements of ADR-02: a committed insert is durable, and a repeated `seq` is refused by the database, not by the code of Editing.
- The change of an aggregate, its outbox row and the record of an applied event commit in one transaction, as ADR-05 needs.

On the bad side:

- Every operation of a page waits for a commit before its ack: one write to the database on the path that QA-01 bounds, to be measured.
- Five PostgreSQL servers run on the single-node reference host, next to Kafka and the services, so their memory must be sized to fit (each limited to 256 MiB in the Kubernetes manifests).
- The log grows with every operation, and needs the snapshots and the compaction that ADR-02 already lists.
- An instance that starts with a new migration runs it before it becomes ready, so a long migration delays its readiness.
- Each server is a single point of failure of its service. The reference deployment is a single node, so replicating the stores is out of scope.

**Compliance.**

- A test appends two operations with the same `seq` to the log of a page: the second is refused.
- The fresh install test of QA-08 starts from empty databases and runs no manual step on them.
- The SLI of QA-01 is measured with the append on PostgreSQL.

### ADR-07: Each runtime has its own microservice chassis, assembled from libraries

**Status:** Accepted.

**Context.** [ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go) puts four services on Go and Editing on Node.js, and records among its bad sides that the skeleton of a service exists twice. Next to its domain, every service needs the same cross-cutting concerns: the health checks and the metrics of [Observability](#observability), its configuration in each environment, the timeout, retry and circuit breaker of [Dependencies at run time](#dependencies-at-run-time), the keyed publication and the idempotent consumers of [Contracts](#contracts), the outbox of [ADR-05](#adr-05-go-publishers-use-a-transactional-outbox-with-polling), the REST APIs of the OpenAPI specifications, the access to the data, the migrations of [ADR-06](#adr-06-each-service-keeps-its-data-in-a-postgresql-server-of-its-own) and the logs. The API gateway needs most of them too. Some concerns are already covered by the platform: Kubernetes finds a service by the DNS name of its Service, injects the configuration of a ConfigMap or a Secret as environment variables, which Compose sets the same way, and polls the health checks. The alternatives were:

- a framework for Go: go-kit, go-micro, or one that generates the code of a service, such as go-zero or Kratos;
- NestJS for Editing;
- Dapr, a sidecar that offers the same building blocks to both runtimes;
- one chassis per runtime, assembled from libraries that each cover one concern.

The last release of go-kit is v0.13.0, of August 2023, and its last commit is of March 2024; its packages for service discovery and tracing cover what Kubernetes already does or what the prototype leaves out. go-micro has a registry and a broker of its own, which overlap with Kubernetes and Kafka; its Kafka broker is in a separate repository of plugins and does not set the key of a message, which the order of the events of an aggregate needs. go-zero and Kratos impose a folder structure of their own on the code they generate. The Kafka transport of NestJS is built on KafkaJS, whose last release is of February 2023, and a NestJS application is built around its decorators. Dapr gives both runtimes one sidecar, but adds a control plane and a sidecar for every service to the deployment, in Kubernetes and in Compose.

**Decision.** Each runtime will have a thin chassis of its own, assembled from libraries:

- One shared Go module is the chassis of the API gateway and of Account, Membership, Discussion and Notification, on Go 1.26 or later. Fastify with its plugins is the chassis of Editing.
- Each concern is covered by these libraries:

| Concern | Go services and API gateway | Editing |
|---|---|---|
| HTTP server, REST APIs from the OpenAPI contracts | `net/http`, with the strict server of `oapi-codegen` | `fastify` |
| WebSocket | The gateway forwards it with `net/http/httputil.ReverseProxy` | `@fastify/websocket` |
| Kafka: keyed publisher, router of the consumers | `ThreeDotsLabs/watermill` with `watermill-kafka` | `@confluentinc/kafka-javascript` |
| Transactional Outbox and Polling Publisher (ADR-05) | `watermill-sql`, with its standard PostgreSQL schema, and the Forwarder of Watermill | None: Editing publishes directly |
| PostgreSQL driver and data access | `jackc/pgx/v5`, with the code generated by `sqlc` | `pg` |
| Migrations (ADR-06) | `pressly/goose` | `node-pg-migrate` |
| Metrics | `prometheus/client_golang` | `fastify-metrics`, on `@prometheus-io/client` |
| Timeout, retry, circuit breaker | `context` of the standard library, `sony/gobreaker/v2` | `opossum` |
| Types of the messages ([ADR-08](#adr-08-contracts-are-json-schema-with-no-schema-registry)) | `go-jsonschema` | `json-schema-to-typescript`, `openapi-typescript` |
| Logs | `log/slog` of the standard library, JSON on the standard output | pino, part of Fastify |
| Health checks, configuration | Two handlers, environment variables read with `os.Getenv` | Two routes, environment variables |

- The libraries appear only in `main` and in the adapters of [Hexagonal Architecture](#hexagonal-architecture), never in the domain model or in the application services.
- No OpenTelemetry: distributed tracing is left out of the prototype ([Observability](#observability)), and Prometheus scrapes the metrics of each service directly.

Watermill realizes the outbox of ADR-05 as follows:

- The change of the aggregate, the outbox row and the record of an applied event share one `pgx.Tx`, which the SQL publisher of Watermill writes into through `TxFromPgx`.
- The PostgreSQL schema orders the rows by the identifier of the transaction that wrote them (`xid8`), and reads a row only once every transaction with a lower identifier has ended, so no row is passed while an earlier transaction is still open. The transactions of one aggregate are serialized, and each one locks its aggregate before any other write, so its events keep their order.
- The row of the consumer group in the offsets table is locked with `FOR UPDATE`, so only one replica at a time reads and publishes the pending rows: the lock between publishers of ADR-05.
- *Marked as sent* is the offset committed for that consumer group: every row up to it has been sent.
- The standard schema keeps the sent rows, and a small periodic task of ours deletes the old ones.
- The `PollInterval` of the Forwarder (500 ms) fits within the 1 s (p99) revocation bound of QA-06.
- The Kafka key of each event is the identity of its aggregate, set through `NewWithPartitioningMarshaler`.
- The consumers deduplicate on the identifier in the envelope of [Contracts](#contracts), never on the `UUID` of a Watermill message, which is empty for the events published by Editing.
- A consumer logs and skips a record that is not a valid envelope: delivered again, it would fail the same way and hold up every event after it in its partition.
- The Go producer is synchronous, so the Forwarder confirms a row only after Kafka acknowledges it.

This narrows the skeleton that ADR-04 records twice to one thin chassis per runtime.

**Consequences.** On the good side:

- Two thin chassis, each a set of libraries that cover one concern each, while discovery, configuration and probes stay with the platform.
- The outbox of ADR-05 is not written by hand: the order, the lock between replicas and the offset of what is sent come from `watermill-sql`.
- The contracts generate code: the REST servers from OpenAPI, the access to the data from SQL, the types of the messages from JSON Schema.

On the bad side:

- More dependencies to keep up to date. Renovate finds them in `go.mod` and `package.json`.
- The `Message` type of Watermill must stay inside the adapters.
- The Kafka client of Confluent for Node.js is a native binding, so the image of Editing is built from an official Node.js image.
- Every Go module needs Go 1.26 or later.
- The cleanup of the outbox and its metrics, the pending rows and the age of the oldest one promised in [Observability](#observability), stay our code, which reads the tables of Watermill.

**Compliance.**

- A fitness function in the CI forbids importing these libraries from the domain and application packages: the depguard rules of golangci-lint for Go, dependency-cruiser for TypeScript.
- The Compliance tests of ADR-05 run against the publisher built on Watermill.
- A test checks that the Kafka key of every event is the identity of its aggregate.

### ADR-08: Contracts are JSON Schema, with no schema registry

**Status:** Accepted.

**Context.** [Contracts](#contracts) gives each contract a specification kept with its service, OpenAPI for the REST APIs and AsyncAPI for the events, and makes the schema of each message the source of the types of both languages. [ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go) leaves the format of those schemas to choose: the events of Editing are produced in TypeScript and consumed in Go, and the reverse. It is also open whether a schema registry checks a new version before it is published. The alternatives were:

- JSON Schema, with JSON on the wire;
- Avro;
- Protocol Buffers.

Avro messages are binary, and are usually read through a schema registry, one more component to deploy. Protocol Buffers are binary too, with solid type generation in both languages, but they are less natural to describe in AsyncAPI, whose schemas are JSON Schema, as those of OpenAPI 3.1 are.

**Decision.** We will write the contracts in JSON Schema:

- The payload of every event and query is a JSON Schema, inside the AsyncAPI specification of the events and the OpenAPI 3.1 specification of the REST APIs. The messages travel as JSON on Kafka and over HTTP, events in the envelope of Contracts.
- Go generates its types with `go-jsonschema` and TypeScript with `json-schema-to-typescript`; Editing generates the types of its calls to Membership with `openapi-typescript`. The generated code is never edited by hand.
- No schema registry. Every producer and consumer of an event lives in this repository, so the pipeline of a change sees the schema and all its consumers. The consumer-driven contract tests of Contracts, in the pipeline of each producer, refuse an incompatible version before it goes to production; a registry would refuse it only once a running producer publishes it.

This settles the format left open by ADR-04.

**Consequences.** On the good side:

- A message can be read as it is, in a Kafka tool or a log.
- One schema language for the REST APIs and the events, with generators in both languages.
- An incompatible schema is caught in the pull request, before a release.
- No registry to deploy (QA-08).

On the bad side:

- JSON messages are larger than binary ones.
- Without a registry, nothing at run time stops an incompatible message: only the tests in the pipeline do.
- The choice holds only while every consumer lives in this repository. A consumer outside it, such as a third-party integration, reopens it.

**Compliance.**

- The CI regenerates the types from the schemas and fails if they differ from the committed ones.
- The contract test of each event checks a producer in one language against a consumer in the other (ADR-04).

### ADR-09: The sign-in token is a JWT signed with Ed25519, in an HttpOnly cookie

**Status:** Accepted.

**Context.** Sign in (US-01) gives the client a token, which the API gateway checks on every request without calling Account (Access Token, [Patterns](#patterns)) and which carries only the identity of the user ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). The client sends it on its REST requests and on the WebSocket of each open page, both through the gateway. Still open were the format of the token, how it is signed, how long it lasts, how it travels and the library that handles it. The alternatives were:

- an opaque token, looked up in Account, or a token signed by Account that carries the identity itself (a JWT);
- for a signed token, a secret shared by Account and the gateway (HS256), or a key pair, RSA (RS256) or Ed25519 (EdDSA);
- the token in an `Authorization` header, kept by the JavaScript of the client, or in an `HttpOnly` cookie;
- a short access token renewed by a refresh token, or a single token that expires.

An opaque token puts Account on the path of every request. With a shared secret, whoever checks a token can also sign one, so the gateway could issue tokens; a key pair leaves signing to Account alone, and Ed25519 keys and signatures are much smaller than RSA ones. The `WebSocket` API of the browser cannot set a header, so the token would travel in the URL of the WebSocket, where the access logs of the Ingress and the gateway may record it, and a token kept by JavaScript can be read by any script injected into the page. A browser sends a cookie by itself, on the upgrade of a WebSocket too, and an `HttpOnly` cookie is out of reach of scripts. Being sent by itself, a cookie could ride on a request from another site, which `SameSite` prevents as long as the client and the API share one site, as the Ingress of [Deployment](devops.html#deployment) already serves them. A refresh token needs an endpoint of its own, a store of the issued tokens and their rotation.

**Decision.** We will sign the identity of the user into a JWT with Ed25519 and carry it in a cookie:

- After a successful Sign in, the REST adapter of Account signs a JWT with `alg: EdDSA` whose claims are only `sub`, the `UserId`, `iat` and `exp`, 8 hours later: no role (ADR-03) and no email address. The domain and the application services of Account do not know the token.
- Account sets it in the cookie `__Host-gotion-token`, with `HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/` and a `Max-Age` of 8 hours.
- The gateway checks the cookie on every REST request but Register and Sign in, and on the upgrade of every WebSocket: the signature against the public key of Account, `EdDSA` as the only algorithm accepted, and `exp`, which is required. A missing, invalid or expired token gets a 401, and the client shows the sign-in. The gateway also refuses the upgrade of a WebSocket whose `Origin` is not the one of Gotion.
- The gateway removes any `X-User-Id` header from the request of the client and sets it to the `sub` of the token. The services take the identity of the user only from that header. For traffic from outside the cluster, the Ingress routes only to the web client and the gateway.
- Only Account holds the private key, from a Secret; the gateway reads the public key from its configuration. The installation generates the key pair, which is never committed. The keys are not rotated. In the `kind` installation (`deploy/kubernetes/traefik/`), Traefik runs in a separate `traefik` namespace with `automountServiceAccountToken: false`, zero Kubernetes API RBAC, and the file provider reading its routes from a ConfigMap and only the copied `traefik/tls` Secret, rather than Traefik's `kubernetesIngress` provider: watching `Ingress` resources in `gotion` requires listing and watching Secrets across that namespace, which Kubernetes RBAC cannot restrict away from `secret/token`. `deploy/kubernetes/ingress.yaml` stays in place for external clusters that run their own Ingress controller.
- Both sides use `golang-jwt/jwt/v5` with `crypto/ed25519`, in a `token/` package of the Go chassis ([ADR-07](#adr-07-each-runtime-has-its-own-microservice-chassis-assembled-from-libraries)) that only Account and the gateway import. Editing reads the header and has no JWT code.
- Sign out clears the cookie in the current browser. JavaScript cannot delete an `HttpOnly` cookie, so the profile page sends `DELETE /v1/sessions` and Account replies with the same cookie attributes and `Max-Age=0`. There is no refresh token.

**Consequences.** On the good side:

- The gateway checks the identity of a request without calling Account, and a signed-in user still reaches the other services while Account is down.
- No script in the page can read the token, and one mechanism covers the REST requests and the WebSocket.
- Only Account can issue a token.
- Editing, on Node.js, needs no JWT library (ADR-04).

On the bad side:

- A token cannot be revoked before it expires: a stolen cookie works for up to 8 hours.
- An open WebSocket can outlive sign-out or token expiry because the gateway checks the token only on upgrade. The role is still checked on every edit (ADR-03), so a removed member stops editing anyway.
- The user signs in again every 8 hours.
- The client and the API must stay on one site. Serving them from different sites reopens this record.
- Changing the key pair signs every user out.
- The services trust `X-User-Id`. Without NetworkPolicies, any pod inside the cluster can reach a service directly and supply another user's identity. A NetworkPolicy can restrict which pods may connect to each service and on which ports. A pod allowed to connect to a port can reach every HTTP route served on that port.

**Compliance.**

- The tests of `token/` refuse a token signed with another algorithm, `none` and `HS256` included, or with another key, and an expired token or one without `exp`.
- A test of the gateway checks that an `X-User-Id` sent by the client never reaches a service.
- Tests check that Sign in sets the cookie and Sign out expires it with the same scope.
- A test checks that the gateway refuses the upgrade of a WebSocket from a foreign `Origin`.
- Unit tests check that `deploy/kubernetes/traefik/` disables service account token automounting, defines no Kubernetes API RBAC resources, uses the file provider instead of `kubernetesIngress`, and mounts only `traefik/tls`.

### ADR-10: A hash of the page picks its instance of Editing

**Status:** Accepted.

**Context.** Every operation of a page goes through one instance of Editing, which relays it to the collaborators (ADR-01), and an instance that crashes must give its pages back within QA-04. ADR-01 left open how the session of a page reaches its instance when Editing runs more than one, and how Editing handles availability when an instance fails. The gateway has to pick that instance when the WebSocket of the page opens, and Editing has to know which pages are its own. The alternatives were:

- a single instance of Editing, for good;
- a table of assignments in a store, written when a page opens and read by the gateway;
- a hash of the page computed by the Ingress controller, which routes the WebSocket itself;
- a fixed rule over the instances of a StatefulSet: `hash(P) mod N`, or consistent hashing on a ring;
- active-passive failover per shard, with a standby instance following the session log and taking over through leader election (a Kubernetes Lease backed by etcd, or a PostgreSQL lock);
- active-active relaying, with several instances relaying the same page by relying on the commutativity of the CRDT.

A single instance never scales out, and while it restarts every page is read-only. A table needs a store, a lookup on every session, a cleanup after a crash and a way to keep two instances from claiming the same page at once. The Ingress exists only in Kubernetes, not with Compose, and Editing could not compute the rule of the controller to know its own pages. With a fixed rule, whoever knows `P` and `N` finds the instance. When `N` changes, consistent hashing moves about `1/N` of the pages where `mod N` moves most of them, but it needs a ring with virtual nodes written in both Go and TypeScript and still needs a handover while `N` changes. Active-passive failover shortens recovery, but adds server-side failure detection, leader election and idle standby capacity for a prototype whose reference deployment is a single node. Active-active relaying avoids consensus on the CRDT merge itself, but breaks the single total order of the session log and the acknowledgement of ADR-02 (which would require a consensus protocol such as Raft or Paxos across relays) and introduces client-centric consistency issues (read-your-writes and monotonic reads) whenever a client reconnects to another relay.

**Decision.** We will route each page with a fixed rule over a StatefulSet, keep one relay per page with no automatic failover, and bound detection and reconnection for QA-04:

- The instances of Editing are a StatefulSet of `N`, each reached by its stable name, from `editing-0.editing` to `editing-(N-1).editing`. Kubernetes runs `N = 2` (`editing-0.editing` and `editing-1.editing`); Docker Compose runs `N = 1`.
- Page `P` belongs to instance `k = FNV-1a(P) mod N`, the 32-bit FNV-1a hash of the page id in lower case, the spelling in which Editing reads it, so the same page in upper case reaches the same instance.
- The client opens the session of a page on `/v1/pages/{pageId}/session`. The gateway reads `P` from the path and forwards the WebSocket to instance `k`.
- Editing computes the same function to know which pages are its own. On `Join session`, an instance refuses any page whose ordinal is not its own with close code `4503` without reading the page or the role, before PostgreSQL fencing (`session_log` primary key and snapshot compare-and-set) ever has to catch a split. At start, before `/health/ready`, each instance replays only its own pages whose log goes past their last snapshot, skipping a page whose replay fails rather than blocking readiness for the whole instance.
- An instance that crashes comes back under the same name and keeps its pages, so nothing is rebalanced. Because the ordinals own disjoint halves of the pages and serialize startup migrations on a PostgreSQL advisory lock, the StatefulSet uses `Parallel` pod management so `editing-0` and `editing-1` start and recover independently instead of one ordinal waiting on the other. Kubernetes still allows at most one pod per ordinal name: on a node failure or network partition, the StatefulSet recreates a pod only once the old one is confirmed terminated. We prioritize safety (never two active relays for one page) over liveness, accepting that a node failure can pass the 60 s bound of QA-04.
- While a page's relay is unreachable, the page becomes read-only on the client (CP for writes; no offline editing, ADR-01). Failure detection and reconnection use fixed thresholds sized for QA-04: the client sends a `ping` every `5 s` and closes the socket if no message arrives from Editing within `10 s` of a ping (about `15 s` worst case while timers run on time); Editing answers `pong` immediately and sends a WebSocket-protocol ping every `15 s`, closing silent connections on the next tick; clients reconnect with full-jitter exponential backoff between `0` and `min(10 s, 0.5 s × 2ⁿ)`, reset after a successful join and with no attempt limit.
- `N` changes only while Editing is stopped.

**Consequences.** On the good side:

- The gateway picks the instance from the path alone, with no store, no lookup and no service discovery.
- Editing scales out by raising `N`. Page ids are random UUIDs, so the hash spreads them evenly and each instance relays about `1/N` of the pages.
- With `N = 2` on Kubernetes, a crash of one instance leaves only its pages read-only, for up to the 60 s of QA-04, while the pages of the other instance stay writable throughout.
- FNV-1a is a few lines in Go and in TypeScript, with no library on either side.
- Checking ownership on `Join session` stops a misconfigured gateway or direct caller immediately with `4503`, before any stale read or write reaches PostgreSQL.

On the bad side:

- Changing `N` moves most pages to another instance, so scaling is planned, with Editing stopped, and never automatic.
- A page never spreads over several instances: all its collaborators load one instance. QA-02 asks for five.
- The pages are shared out by number, whatever their activity, so a few busy pages can load one instance more than the others.
- Running `N = 2` on Kubernetes consumes memory for two Node.js processes on the single-node reference host (each limited to 512 MiB), and on a single physical host isolates process or pod crashes rather than host failures.
- On a node failure or network partition, waiting for StatefulSet pod termination confirmation can exceed the 60 s recovery bound of QA-04.
- Other single points of failure remain unreplicated in the single-node prototype: Editing's PostgreSQL (ADR-06), single-broker Kafka with replication factor 1, and the single-replica API gateway.
- The gateway and Editing must agree on `N` and on the function. If they disagree, Editing closes the mismatched sessions with `4503` until both sides share the same configuration.
- The REST requests of Editing, such as Set title and the page tree, reach Editing through its Service, so any instance may get them. That holds as long as they only read and write the store that the instances share, as these two do ([Editing](#editing-1)); a REST request that needs the state of a session would have to be routed like the WebSocket.

**Compliance.**

- A test of the gateway opens the sessions of several pages with one and with three instances, and checks that each reaches the instance `FNV-1a(P) mod N`, in lower and upper case.
- The gateway and Editing test their hash on the same page ids with the same expected instances (`N = 1` and `N = 3` in the gateway, `N = 2` and `N = 3` in Editing), so the two sides cannot drift apart.
- Tests of Editing check that `Join session` closes a page of another instance with `4503` without reading the page or the role, and that startup replay takes only the instance's own pages.
- The chaos test of QA-04 on Kubernetes runs with `N = 2`, kills one instance under load across pages of both instances, and checks that the pages of the surviving instance stay writable while those of the killed instance lose zero acknowledged edits and accept edits again within 60 s.

### ADR-11: Joining a block leaves a join point in the text of the block before

**Status:** Accepted. It supersedes the join of blocks in [ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations).

**Context.** ADR-01 joins a block to the one before it (Backspace at its start) by removing its marker, so that its characters belong to the block of the previous marker. That block is the one before it only while the two are neighbours in the sequence too, which two common cases break:

- once a block has been moved or nested, the block before it in the tree may own another marker: in the sequence `[mA] aaa [mB] bbb [mC] ccc`, with C moved between A and B, removing the marker of B gives "bbb" to A instead of C;
- once the block between two others is deleted, its marker stays between them, so removing the marker of the next block gives its characters to the deleted one, where they are hidden.

Editing refuses such joins for now. The second case follows every deletion of a block, so the refusal leaves the blocks around a deleted one unable to be joined. ADR-01 also leaves open what a join does to the blocks nested in the joined block and to the comment threads anchored to it. The alternatives were:

- copy the characters of the joined block to the end of the block before, when the two are not neighbours;
- use the move operation for lists to reposition those characters in the sequence;
- keep the marker of the joined block and point it at the block it is joined to, whose text becomes its own followed by that of the blocks joined to it, in the order of the joins;
- keep the marker of the joined block and insert, at the end of the text of the block before, an element of the sequence where the text of the joined block is shown.

Copying brings back, for these joins, what made ADR-01 give up the copy: an edit made meanwhile on the copied characters still targets the old ones and stays, hidden, with the joined block. The list move operation handles one element at a time. If we move a range character by character, a concurrent edit inside the range stays behind. The operation leaves open how to move a whole range, especially when two ranges overlap in part or the destination lies inside a range being moved. Pointing the marker at a block breaks once that block is divided: the joined text follows the block, not a place in its text, so it stays with the first part even when the division falls before it. An element of the sequence is a place in the text, which a division leaves on its side like the characters around it. It moves a range too, but only the characters of one marker, which never overlap those of another, and a destination inside that range is a loop that Editing can refuse.

The blocks nested in the joined block could become children of the block it is joined to, or take its place. BlockNote, the editor of the client, lifts them into the place of the joined block when it merges the text, so with the second the replica shows what the editor already shows.

The threads of the joined block could be deleted with it, moved to the block it is joined to by a new event that Discussion consumes, or left on their anchor. Deleting them loses a discussion to a Backspace. Moving them breaks the rule that the anchor of a thread never changes, and adds a contract and a consumer.

**Decision.** We will join a block by leaving a join point in the text of the block before it:

- Joining a block B keeps its marker and inserts a *join point* that names B: an element of the sequence, placed like a character at the position that the operation carries; Backspace gives the position where a character typed at the end of the block before would go. B leaves the tree and is joined to the block that shows the join point.
- The characters of a marker are still those after it up to the next marker of a block that holds text (ADR-01). Those of B are shown at its join point instead of after its marker, and a join point among them shows in turn the text of the block joined there. No character is copied or moved, so an edit made meanwhile on the text of B stays on the same characters and shows at the join point.
- Every join works this way, between neighbours too, and no marker is ever removed: removing one would add the characters before it to the text of the previous marker, and so to the join point that may show that text elsewhere.
- Dividing a block is unchanged: the new marker takes the characters after it and the join points among them, so a text joined at the end of a block stays at the end of the second part.
- The blocks nested in B take its place in the tree, in their order, whenever they got under it: a block inserted or moved under B at the same time as the join takes it as well, and a concurrent move of B moves them. A concurrent update of B has no effect.
- A deletion of B at the same time as the join wins, as in ADR-01, and deletes its characters and the blocks nested in it. Otherwise the text of B follows the block that shows it: deleting that block deletes it, while deleting the old parent of B does not. A join to a block deleted at the same time is not refused: its join point is hidden like a character typed in a deleted block, so the text of B is deleted in either order.
- A join to a block still in the page emits no event, and the comment threads of B keep their anchor: the client shows them on the block that shows the join point of B. Once the text of B is deleted, with B or with the block that shows it, or at once by a join to a block already deleted, Editing emits a Block Deleted for B, and Discussion deletes its threads.
- Editing refuses joining a page block, joining a block that is already joined, and a join whose join point would land in the text of B itself, directly or through other joins. The last two can happen only with another join or a move at the same time. A replica that holds both orders the joins by their identities, as it orders the moves: the one that would join a block a second time or close a loop has no effect and is reported, and Editing refuses the join that arrived when the report names any join.

```txt
sequence:  [mA] aaa  [mB] bbb  [mC] ccc ⟨B⟩      ⟨B⟩ is the join point of B
tree:      A, C                                  B joined to C
shown:     A "aaa", C "cccbbb"
```

**Consequences.** On the good side:

- A block can be joined to the one before whatever moves, nestings and deletions came first: Editing refuses no join because of them, except the join of a block that is itself deleted or nested in a deleted block, as it refuses any change to such a block.
- No character is copied, so an edit made meanwhile on the text of a joined block keeps its effect (QA-05), as with the divisions of ADR-01.
- A join point is placed like a character, and which joins take effect depends only on the operations a replica holds and on their identities, not on the order it applied them in: two replicas that hold the same operations show the same page (QA-05), although each applies its own operations before those of the others.
- A marker is never removed, so a character changes marker only when a division inserts a new one before it.
- Discussion does not change, and neither does the schema of Block Deleted: the anchor of a thread still never changes.
- No block nested in a joined one is lost, not even one inserted under it at the same time, and the join needs no move for them.

On the bad side:

- The sequence gets a third kind of element, and reading the text of a block follows its join points: the index over the sequence that long pages need ([CRDT package](implementation.html#crdt-package)) has to follow them too.
- The blocks that took the place of a joined block still have it as their parent, with keys among its children, so the place of a block inserted next to them may be under the joined block: the tree has to give that place to the client.
- The join carries the position of its join point, so its form in the protocol changes, and with it the operations in the session log (ADR-02).
- The text of a joined block follows the block that shows it, while the blocks nested in it follow its place in the tree: a deletion reaches the two in different ways.
- A join to a block deleted at the same time loses the text of the joined block, as QA-05 allows for an edit to a deleted block.
- Join points stay for good, like markers and deleted characters, and no operation removes one, so undoing a join is still to be settled.

**Compliance.**

- The test of QA-05 also joins blocks that are not neighbours in the sequence: after moves, after nestings, after the block between them is deleted, and blocks with others nested in them, inserted or moved there at the same time included. It checks what ADR-01 lists, counting as deleted a block whose text is shown by a deleted block.
- Tests on the CRDT module check that, of two joins of the same block or of two joins that would close a loop, the one with the greater identity has no effect on every replica and is reported. Tests of the domain of Editing check that it refuses the join that arrived in both cases, and that deleting a block emits a Block Deleted for each block whose text it shows.

Deterministic tests on the CRDT module check that the rows of the table of ADR-01 still hold, and pin down these outcomes too. As there, Alice and Bob start from the blocks shown, act at the same time, and every replica ends with the last column; the blocks were typed one after the other, before the moves, nestings, joins or deletions that the first column lists after them.

| Blocks | Alice | Bob | Every replica |
|---|---|---|---|
| "red", "green", "blue", then "blue" moved before "green" | Joins "green" to "blue" | Types "!" at the end of "green" | "red" and "bluegreen!" |
| "red", "green", "blue", then "blue" nested in "red" | Joins "green" to "blue" | Types "!" at the end of "green" | "red", with "bluegreen!" nested in it |
| "red", "green", "blue", then "green" deleted | Joins "blue" to "red" | Types "!" at the end of "blue" | "redblue!" |
| "red", "green", "blue", then "blue" moved before "green" | Joins "green" to "blue" | Divides "blue" before "ue" | "red", "bl" and "uegreen" |
| "red", "green", "blue", then "blue" moved before "green" and "green" joined to it | Divides "bluegreen" before "green" | Types "!" at the end of "green" | "red", "blue" and "green!" |
| "red", "green", with "blue" nested in "green" | Joins "green" to "red" | Inserts "pink" under "green", after "blue" | "redgreen", "blue" and "pink" |
| "red", "green", "pink", with "blue" nested in "green" | Joins "green" to "red" | Moves "green" after "pink" | "redgreen", "pink" and "blue" |
| "red", "green", with "blue" nested in "green" | Joins "green" to "red" | Deletes the block "green" | "red" |
| "pink", "red", "green" | Joins "green" to "red" | Deletes the block "red" | "pink" |

### ADR-12: Godog runs the report's acceptance scenarios

**Status:** Accepted.

**Context.** The functional requirements already give the acceptance scenarios in Gherkin. US-03 exercises Membership, Account, Editing and Discussion, including effects delivered through Kafka. The report and CI need to agree on which behavior the system verifies when a story or one of its examples changes.

**Decision.** Write the scenarios of each story once, in `docs/_includes/features/<ID>.feature`. The functional requirements include that file in their Gherkin block, and a standalone Go 1.26 module passes the same file to Godog by story ID. The runner can select a tagged subset when a story has other scenarios without step definitions. US-02 selects `@export` and US-03 runs in full. Strict mode makes undefined, ambiguous and pending steps fail. The CI runs the suite against the whole system in Compose after readiness. The steps use `net/http` through the gateway and `coder/websocket` for Editing, which lets them check the acknowledgement of a block edit. They query Account inside the Compose network to observe its stored main workspace. [Godog](https://pkg.go.dev/github.com/cucumber/godog) · [coder/websocket](https://pkg.go.dev/github.com/coder/websocket)

**Consequences.** Changes to a feature file can fail the same system job as changes to the services. Each case needs fresh users and workspaces, and event-driven assertions have to allow bounded time for propagation. To confirm that Account handled a removal before asserting that another workspace remains the main one, the test observes the effect of a later removal on the same Kafka partition.

**Compliance.** A change to a feature file selects the `system` job. The runner rejects a missing, malformed or empty feature file. It runs every selected case without the Go test cache and fails if the export selection loses a case. [Acceptance scenarios](implementation.html#acceptance-scenarios)

### ADR-13: Editing tells the open sessions of a workspace that its page tree changed

**Status:** Accepted.

**Context.** The client keeps a copy of the page tree, from which the sidebar, the header of the page and the page blocks take the titles, icons and covers, and Set title, icon, cover replaces the whole metadata of a page, so the last write to commit wins ([Editing](#editing-1)). The copy was read only when a page opened: a member who renamed a page left the others, and the same user in another window, with the old title until they opened another page, and a change made from there sent the old metadata back and undid the rename. The content, instead, reaches every collaborator at once through the session of the page. The sessions of the pages of one workspace are spread over the instances of Editing ([ADR-10](#adr-10-a-hash-of-the-page-picks-its-instance-of-editing)), while a change of the tree may come from any instance, through REST or through a policy. The alternatives were:

- each client reads the tree again every few seconds;
- Editing pushes the new metadata over the session;
- Editing pushes over the session only the news that the tree changed, and the client reads it again;
- the metadata becomes part of the content, with the title as text of the CRDT;
- a Kafka topic of the changes of the pages, which every instance consumes.

Polling costs a read for each client every few seconds whether anything changed or not, and the period is the delay. Pushing the metadata needs the rows in the notification and an order between the pushed rows and the reads and writes of the client, which already keeps its reads and the answers to its own writes in order; a message with nothing in it lets the same reads carry everything, so a message lost or late costs one more read and nothing else. The title as text of the CRDT would merge concurrent typing instead of letting the last write win, but the sidebar shows the titles of pages whose sessions the client has not joined, so the tree would have to read them from the log of each page. A Kafka topic would need each instance in a consumer group of its own, and Editing writes the pages with no outbox; the instances already share PostgreSQL, and already listen on it for the session exits.

**Decision.** We will notify the changes of the page tree through PostgreSQL, and forward them to the clients as a message with no content:

- A trigger on the table `pages` sends the workspace of each row inserted, updated or deleted with `NOTIFY` on the channel `page_trees`. PostgreSQL delivers it once the transaction commits, in the order of the commits, never for a transaction rolled back, and once for each workspace in a transaction.
- Every instance listens on `page_trees` on the connection where it listens to the session exits, and sends Page Tree Changed to each connection of its sessions of that workspace.
- After each new connection to PostgreSQL, the first one included, an instance sends Page Tree Changed to all its connections, since a notification sent while the connection was down is lost.
- The client reads the tree again at each Page Tree Changed and at each join, the first one included, and drops an answer older than what it shows, as for any read; if a save of its own answered while the read was in flight and discarded it, it reads again.

**Consequences.** On the good side:

- A rename, a new sub-page or a deletion reaches the sidebar, the header and the page blocks of every member with a page of the workspace open, on any instance, within a few round trips.
- No writer of the table can leave the notification out, and a rollback sends none.
- The protocol gains one message with no field; a client of the previous version reloads on it, as on any message it cannot read.

On the bad side:

- Each change costs one read of the whole tree for each open page of the workspace, and a burst of changes, such as a title being typed, one read for each write that commits.
- Set title, icon, cover still writes the whole metadata: two members who change different fields of the same page within the same round trip undo each other's change, and the last commit wins.
- A transaction that notifies takes the lock of the queue of the notifications of PostgreSQL as it commits, so the transactions that change a page commit one at a time. The pages change far less often than their content, which does not go through the table.

**Compliance.**

- The test of the session exits on PostgreSQL creates, renames and deletes pages, and checks that the sessions of the workspace on two instances hear of each change, only once its transaction commits, that a page of another workspace reaches none of them, and that after a dropped connection the sessions hear again.
- A test of the session of the client against Editing checks that a change of the tree reaches every client of the workspace over the WebSocket; the tests of the client check the read at each join and at Page Tree Changed, that a page renamed elsewhere shows its new title in the header and in the sidebar, and that the client repeats a read that a save discarded.
