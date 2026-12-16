## Tactical Design

### Building blocks

Each bounded context has its own model, drawn as a UML class diagram with the DDD stereotypes `Aggregate Root`, `Entity`, `Value Object`, `Repository`, `Factory`, `Domain Service` and `Domain Event`. A box groups the classes of one aggregate. Every aggregate root has a repository that stores and loads it whole, and a factory only where creating it has a rule to keep. Of the domain events, the diagrams draw only User Registered: it is what makes Account create the first workspace of a new user on its own, with no command from the user (US-01). The other events are listed in the command table of the aggregate that emits them.

Three rules shape every aggregate:

1. **Only the root is referenced from outside.** Inner entities, such as the blocks of a Page
   Block Tree, change only through a command on the root, which checks the invariants first.
2. **Aggregates refer to each other by identity.** A Page holds a `WorkspaceId`, never the
   Workspace. Across contexts the identities are the only thing shared: `UserId`, `WorkspaceId`,
   `PageId`, `BlockId`.
3. **One command changes one aggregate, in one transaction.** A rule that spans two aggregates is
   kept by a policy that reacts to an event, so it holds eventually rather than at once. Those
   rules are collected in [Rules across aggregates](#rules-across-aggregates).

An aggregate and its factory keep only what lies inside the aggregate. A check on data outside
it, such as an email address no other user has or a role held by Membership, is a precondition
of the command, not an invariant: the application service that handles the command asks a
domain service first, and calls the factory or the root only if the check passes. The domain
services that ask another context are ports, so their call over the network never runs inside
a method of an aggregate. The diagrams therefore draw no aggregate or factory using a domain
service.

For each aggregate, the commands are listed with who issues them: an actor, named by the role
the command requires, or a policy. A role is held by Membership, so the commands of the other
contexts check it from outside, as summarised in [Roles](#roles).

### Account

```mermaid
classDiagram
  direction LR
  namespace User_aggregate {
    class User {
      <<Aggregate Root>>
      id: UserId
      email: Email
      password: PasswordHash
      name: PersonName
      mainWorkspace: WorkspaceId [0..1]
      createWorkspace(name) Workspace
      changeName(name)
    }
    class Email {
      <<Value Object>>
    }
    class PersonName {
      <<Value Object>>
    }
    class PasswordHash {
      <<Value Object>>
    }
  }
  namespace Workspace_aggregate {
    class Workspace {
      <<Aggregate Root>>
      id: WorkspaceId
      name: WorkspaceName
    }
    class WorkspaceName {
      <<Value Object>>
    }
  }
  class UserRepository {
    <<Repository>>
  }
  class WorkspaceRepository {
    <<Repository>>
  }
  class UserFactory {
    <<Factory>>
    create(email, password, name) User
  }
  class EmailAvailability {
    <<Domain Service>>
    isAvailable(email) Boolean
  }
  class UserRegistered {
    <<Domain Event>>
    user: UserId
  }
  User --> Email
  User --> PasswordHash
  User --> PersonName
  Workspace --> WorkspaceName
  User ..> Workspace : mainWorkspace, by id
  UserRepository ..> User : stores
  WorkspaceRepository ..> Workspace : stores
  UserFactory ..> User : creates
  EmailAvailability ..> UserRepository : uses
  UserRegistered ..> User : createFirstWorkspace
  User ..> Workspace : creates
```

#### User

The identity that signs in (US-01), and the owner of the user's main workspace (US-02).

- The email address is unique among users. The rule spans every User, so Register asks `EmailAvailability` to check the address against the `UserRepository` before the User factory creates the user. Checking and then creating is not atomic, so the store of the users also keeps the address unique, and of two concurrent registrations with the same address the second fails.
- The password is kept only as a `PasswordHash`; signing in compares against it and changes no
  state.
- The first and last name form a `PersonName`, given on registration or later on the profile. Each part is optional, trimmed, at most 100 characters and without control characters. No other context keeps the name, so changing it raises no event.
- The profile of a user, their name and email address, is shown only to their fellows: those who share a workspace with them, as members or one of the two invited. Who shares a workspace is Membership's to know, so Account asks it ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)), and when Membership does not answer a user reads only their own profile.
- Opening a workspace checks that it exists and that the user is a member, then sets it as the user's main workspace (see [Roles](#roles) and [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). If Membership does not answer, the opening is refused and main stays as it was. This check only decides what Account saves as main; the pages of the workspace are guarded by Editing.
- At login the client opens the main workspace. When main is unset, or the user no longer belongs to it, the client opens the first workspace of the *Workspace directory* instead, and that one becomes main. A user with no workspaces sees an empty directory, from which they can create a workspace or accept an invitation.
- If the user loses the workspace they are working in, Editing makes them leave its sessions and the client opens the first workspace of the *Workspace directory*, as at login, and that one becomes main.
- On Member Removed, Member Left or Workspace Membership Deleted, a policy clears main if it is the workspace the user lost. If the user has opened another workspace since, main already points there and stays.

| Command | Issued by | Event |
|---|---|---|
| Register | Visitor | User Registered |
| Sign in | User | None |
| Change name | User | None |
| Set main workspace | User, on opening a workspace; policy *when the user loses their main workspace, clear it* | Main Workspace Changed |

The main workspace belongs to User, since login must remember it across sessions. Opening a workspace updates that one aggregate. The active workspace stays a navigation choice of each client, which takes the workspaces it can open from the *Workspace directory*, composed by the API gateway from Membership and Account ([API Composition](#api-composition)).

#### Workspace

A separate space of pages (US-02). The name is a `WorkspaceName`, never blank.

- A workspace is created by a user, through `createWorkspace` on User, so it always has a registered creator, whom Workspace Created carries. The user itself does not change, so one command still changes one aggregate: recording a visit stays a separate command.
- Only an Admin of the workspace renames or deletes it.
- A deleted workspace accepts no further command. Its root page and its Workspace Membership are
  removed by policies, not in the same transaction.

| Command | Issued by | Event |
|---|---|---|
| Create workspace | User; policy *whenever a user registers, create their first workspace* | Workspace Created |
| Rename workspace | Admin | Workspace Renamed |
| Delete workspace | Admin | Workspace Deleted |

### Membership

```mermaid
classDiagram
  direction LR
  namespace Workspace_Membership_aggregate {
    class WorkspaceMembership {
      <<Aggregate Root>>
      workspace: WorkspaceId
      members: Member[1..*]
      invitations: Invitation[*]
    }
    class Member {
      <<Entity>>
      user: UserId
      role: Role
    }
    class Invitation {
      <<Value Object>>
      invitee: UserId
      role: Role
      invitedBy: UserId
    }
    class Role {
      <<Value Object>>
      Admin
      Editor
      Viewer
    }
  }
  class WorkspaceMembershipRepository {
    <<Repository>>
  }
  class WorkspaceMembershipFactory {
    <<Factory>>
    create(workspace, creator) WorkspaceMembership
  }
  class UserLookupService {
    <<Domain Service>>
    findByEmail(email) UserId
  }
  WorkspaceMembership "1" *-- "1..*" Member
  WorkspaceMembership "1" *-- "*" Invitation
  Member --> Role
  Invitation --> Role
  WorkspaceMembershipRepository ..> WorkspaceMembership : stores
  WorkspaceMembershipFactory ..> WorkspaceMembership : creates
```

#### Workspace Membership

Who belongs to one workspace, with which role, and who has been invited to it (US-03). It is
identified by the `WorkspaceId` of its workspace.

- **A workspace always keeps at least one Admin.** Change member role, Remove member and Leave
  workspace are refused when they would leave no Admin: the last Admin has to promote another
  member before stepping down or leaving. The board had this rule as a purple sticky, but it
  forbids an operation rather than reacting to an event, so it is an invariant, not a policy.
- The membership starts with the creator of the workspace as its only member, an Admin. The `WorkspaceMembershipFactory` creates it that way, with no invitation, so there is no moment without an Admin.
- A user is a member at most once, with exactly one role.
- Only an Admin invites, changes roles and removes members. This check is local, since the roles
  live here.
- Remove member and Leave workspace may leave the user with no workspaces (US-03); only the last-Admin invariant prevents either operation.
- An invitation is addressed to a registered user, who receives it as an in-app notification (US-10), and who is neither a member nor already invited. It carries the role the invitee will have, chosen by the Admin.
- The Admin invites by email. Before the command reaches the membership, the `UserLookupService` asks Account whether the address belongs to a registered user and gets their `UserId`; only then does the membership add the invitation. The other checks are local to the membership.
- Only the invitee accepts or declines an invitation, and either answer ends it. An invitation does not expire: it stays pending until the invitee answers. It never changes in between, and a user has at most one pending invitation per workspace, so it is a value object told apart by its invitee.

| Command | Issued by | Event |
|---|---|---|
| Create workspace membership | Policy *whenever a workspace is created, accept the creator as Admin*, carried out by the factory | Member Joined |
| Invite member | Admin | Member Invited |
| Accept invitation | Invitee | Member Joined |
| Decline invitation | Invitee | Invitation Declined |
| Change member role | Admin | Member Role Changed |
| Remove member | Admin | Member Removed |
| Leave workspace | Member | Member Left |
| Delete workspace membership | Policy *whenever a workspace is deleted, delete its membership* | Workspace Membership Deleted |

### Editing

```mermaid
classDiagram
  direction TB
  namespace Page_aggregate {
    class Page {
      <<Aggregate Root>>
      id: PageId
      workspace: WorkspaceId
      metadata: PageMetadata
      createSubPage(id) SubPage
      openSession() RealTimeEditingSession
    }
    class RootPage
    class SubPage {
      parent: PageId
    }
    class PageMetadata {
      <<Value Object>>
      title: String
      icon: IconName[0..1]
      cover: Url[0..1]
    }
  }
  namespace Page_Block_Tree_aggregate {
    class PageBlockTree {
      <<Aggregate Root>>
      page: PageId
      blocks: Block[*]
      text: Sequence
    }
    class Block {
      <<Entity>>
      id: BlockId
      content: BlockContent
      children: Block[*]
    }
    class BlockContent {
      <<Value Object>>
    }
    class TextContent {
      <<Value Object>>
    }
    class HeadingContent {
      <<Value Object>>
      level: Integer
    }
    class BulletedListContent {
      <<Value Object>>
    }
    class NumberedListContent {
      <<Value Object>>
    }
    class ToDoContent {
      <<Value Object>>
      checked: Boolean
    }
    class CodeContent {
      <<Value Object>>
      language: CodeLanguage[0..1]
    }
    class PageBlockContent {
      <<Value Object>>
      subPage: PageId
    }
  }
  namespace Real_time_Editing_Session_aggregate {
    class RealTimeEditingSession {
      <<Aggregate Root>>
      page: PageId
      workspace: WorkspaceId
      presence: Presence
      replicas: Replica[*]
      closed: Boolean
    }
    class Presence {
      <<Value Object>>
      collaborators: UserId[*]
    }
    class Replica {
      <<Value Object>>
      number: Integer
      user: UserId
    }
    class Edit {
      <<Value Object>>
      author: UserId
      change
    }
  }
  class PageRepository {
    <<Repository>>
  }
  class PageBlockTreeRepository {
    <<Repository>>
  }
  class RealTimeEditingSessionRepository {
    <<Repository>>
  }
  class AccessLookupService {
    <<Domain Service>>
    access(user, workspace) Access
  }
  Page --> PageMetadata
  PageBlockTree "1" *-- "*" Block
  Block "1" *-- "*" Block : children
  Block --> BlockContent
  BlockContent <|-- TextContent
  BlockContent <|-- HeadingContent
  BlockContent <|-- BulletedListContent
  BlockContent <|-- NumberedListContent
  BlockContent <|-- ToDoContent
  BlockContent <|-- CodeContent
  BlockContent <|-- PageBlockContent
  RealTimeEditingSession --> Presence
  RealTimeEditingSession "1" *-- "*" Replica
  RealTimeEditingSession ..> Edit : relays
  Page <|-- RootPage
  Page <|-- SubPage
  SubPage ..> Page : parent, by id
  PageBlockTree ..> Page : page, by id
  PageBlockContent ..> SubPage : subPage, by id
  RealTimeEditingSession ..> Page : page, by id
  PageRepository ..> Page : stores
  PageBlockTreeRepository ..> PageBlockTree : stores
  RealTimeEditingSessionRepository ..> RealTimeEditingSession : stores
  Page ..> SubPage : creates
  Page ..> RealTimeEditingSession : creates
```

#### Page

A document of a workspace, with its metadata and its place in the page tree (US-04, US-05).

- **A page is either the root page of its workspace or a sub-page.** `RootPage` and `SubPage` are the two forms of the one root of the Page aggregate, and a page never turns from one into the other. Only a sub-page has a parent, and it always has one.
- **Each workspace has exactly one root page.** It is created only by the policy on Workspace Created and deleted only by the policy on Workspace Deleted. Its `PageId` is a new UUID like that of any other page, so the rule rests on the database of Editing: a unique constraint on the workspace of the root pages refuses a second root page of the same workspace, for instance when Workspace Created is delivered again.
- **Editing keeps the workspace of every page.** A `PageId` is a UUID and does not tell the workspace of its page: a sub-page's is a new UUID, and the sub-page gets the workspace of its parent. A page never changes workspace, so another context that needs it asks Editing once and keeps the answer, as Discussion does when it opens a thread.
- **A sub-page is created and deleted only through its page block.** Inserting the page block in the tree of the parent page fires Create page, and deleting it fires Delete page. Each sub-page therefore has exactly one page block, and nothing flows back from Page to the block, so the loop raised while reviewing the board cannot happen. Moving the page block fires nothing on Page: a page block moves only inside the tree of its page, so its sub-page keeps its parent, and the page tree that the sidebar shows keeps no order among the sub-pages of a page for a move to change.
- The parent of a sub-page is the page whose tree holds its page block, in the same workspace. The parent creates it, through `createSubPage` on Page, so the sub-page always gets the workspace of its parent, and the `PageId` that its page block already holds. The parent itself does not change, so one command still changes one aggregate.
- **A sub-page exists before anyone learns of its page block.** The policy on Block Inserted creates it once the page block is in the session log, and Editing acknowledges and relays the page block only after that, so a client that opens the sub-page from a page block that Editing acknowledged or relayed finds it, unless a later operation, such as one among those a rejoin missed, has deleted the page block since. A page block whose sub-page could not be created, because the database failed or Editing stopped in between, is in the log without an ack; the replay of the log, when the page opens again, creates the sub-pages its page blocks still miss. The policy on Block Deleted runs after the relay instead, since it waits for Kafka: it publishes Page Deleted before it removes the page, so a stop in between leaves the page to be deleted again rather than losing the event.
- Deleting a page is final (US-04): its sub-pages, its session and its content are deleted with it, by the policy on its Page Deleted. A page knows its parent but not its sub-pages, so the deletion goes through the page tree, where Editing keeps the parent of every page: the policy deletes each page whose parent is the deleted page, and the Page Deleted of each one takes the deletion a level down, to the last level. The Page Block Tree of the page would not find them all: a sub-page whose page block was deleted, and whose own deletion a stop cut off, is no longer among the page blocks of the tree but still names its parent, and the tree is in memory only on the instance of Editing that holds its page.
- A sub-page is created only while its parent is stored. The database orders the creation of a sub-page and the removal of its parent, so the deletion either finds the sub-page or the sub-page is never stored, and a page block inserted in a page that is being deleted leaves no sub-page behind.
- The metadata is set only on the page itself. The page block shows the title, icon and cover through the read model, the table of the pages that the client reads as the page tree ([Editing](#editing-1)), without keeping a copy, so nothing in the block has to follow it.
- Setting the metadata on the page itself needs a role that may change the content. The roles live in Membership, so the `AccessLookupService` is asked before the command reaches Page. It only says whether a user of the workspace can read the content or also change it. It reads a local copy of the roles, fed by the events of Membership, and asks Membership only when the copy has no row ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)).
- The title is plain text. Icon and cover are optional. The icon is the name of an icon from the Lucide set, which the client draws, so the page stores no image. The cover is a link to an image, because no story asks for uploading files.

| Command | Issued by | Event |
|---|---|---|
| Create page | Policies *whenever a workspace is created, create its root page* and *whenever a page block is inserted, create the sub-page* | Page Created |
| Set title, icon, cover | Editor | Page Metadata Changed |
| Delete page | Policies *whenever a page block is deleted, delete the page as well*, on Block Deleted, *whenever a page is deleted, delete its sub-pages*, on Page Deleted, and *whenever a workspace is deleted, delete its root page* | Page Deleted |

#### Page Block Tree

The Page Block Tree holds one page's content (US-06, US-07). It starts empty under the page's `PageId`, so it needs no separate creation command.

Every client applies edits immediately. Editing uses the same [CRDT](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations) on its own replica ([ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go)). Editing processes each page's operations one at a time, checking them against all accepted edits. Some violations emerge only after applying an operation. Editing withdraws failed edits and appends accepted ones to the [session log](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log). Acknowledgement, relay and event publication wait for the append. If it fails, Editing rebuilds from the log immediately or at the next join.

**Kept by the CRDT.** Concurrent edits can arrive in different orders. The [CRDT package](implementation.html#crdt-package) gives every replica the same result (QA-05).

- Each block has one parent, either the page or another block. Position keys order siblings. Marker order in the page's text sequence breaks ties, keeping concurrent divisions in text order.
- Deletion hides the entire subtree, including blocks moved into it before the deletion reaches the log.
- The greater operation identity wins concurrent updates or moves of the same block. Updates replace `BlockContent` while text stays in the sequence. Code blocks display plain text and page blocks hold none.
- Joining B to A displays B's text, including concurrent edits, at a join point in A ([ADR-11](#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)). Concurrent updates to B's type or properties have no visible effect. Its children take its place, following any concurrent move of B. Deleting A removes the joined text too.
- Text inserted inside a style mark inherits it. For overlapping marks of the same style the greatest identity wins. Where inline code overlaps another style the editor shows only code and the replica keeps both.

**Checked by Editing.** The protocol decoder closes the connection as malformed (4400) for unknown fields or out-of-range values such as heading level 7. A valid message can still break a domain rule. Editing then refuses the operation and its author's queued dependent edits before relay. The author reverts them.

- Updating a block can change its type while preserving its `BlockId`, position and comment threads. Only inserting or deleting a page block creates or deletes a sub-page, so page blocks cannot be updated, created by an update or joined into another block.
- A sub-page needs a lowercase UUID. It must be unique across existing pages and all page blocks, including deleted ones. Submit edit checks across workspaces. The append claims the ID under a unique constraint, preventing two instances from accepting the same ID before either creates the page.
- Text deletion can target only existing characters. Formatting accepts the five marks the [Editing client](implementation.html#editing-client) and Markdown export support (BR-03).
- A join needs a preceding text marker. Editing rejects duplicate joins and cycles. A move cannot put a block under itself or a descendant. If A moves under B while B moves under A, Editing accepts the first arrival. Even if the second move has a smaller timestamp, refusing it protects the acknowledged move.
- Editing refuses updates, moves, deletions and joins of deleted blocks or their descendants, and insertions or moves under them. Restoring a deleted page block would leave it without its sub-page. Typing in a deleted block remains possible but hidden.
- A division cannot recover characters or join points from a block that left the page, even through a join. Deleted characters count because concurrent typing can still refer to them. A division accepted before deletion keeps its new block. A marker that takes nothing remains legal, so a user can insert just after a deleted block. Concurrent typing at that boundary can land in the new block.

**Events reflect what changed on Editing's replica.** A move that leaves a block in place emits nothing. Rejecting cycles and ineffective joins protects the effects of earlier operations, so their events need no correction.

- Block Deleted identifies each block that leaves the page. Discussion deletes its anchored threads. The event lists the page blocks removed with it so their sub-pages can be deleted.
- The tree emits Block Inserted and Block Moved only for page blocks. The first triggers sub-page creation. No policy follows the second because moving within a page preserves the [sub-page's parent](#page).

A new block type needs a `BlockContent` variant, decoding and rendering. Storing the type and its fields requires no migration or change to other aggregates while the generic operations suffice (QA-09).

| Command | Issued by | Event |
|---|---|---|
| Insert block | Collaborator via *Submit edit* | Block Inserted for a page block |
| Update block | Same | None |
| Move or nest block | Same | Block Moved if a page block changes position |
| Delete block | Same | Block Deleted for each removed block |
| Join block | Same | Block Deleted for each block whose text joins an already deleted block. Otherwise threads keep their anchors and the client hides them while the block is joined. |
| Edit text | Same | None |
| Delete block tree | Policy *whenever a page is deleted, delete its block tree*, after deleting its sub-pages | None. The [page tree](#page) identifies the sub-pages. |

#### Real-time Editing Session

The shared editing of one page (US-08). It is identified by the `PageId` of its page. As agreed
while reviewing the board, the session exists even with a single collaborator: the first Join
session opens it, so editing alone and editing together follow the same path.

- Opening goes through `openSession` on Page, so a session exists only for a page that exists; the Join session that opens it then adds its collaborator, who starts its presence. It keeps the workspace of its page, which never changes, for the checks on later joins and edits. The page itself does not change, so one command still changes one aggregate.
- Join session gives the replica of the collaborator its number, the next one of the page, and the session records the user it gave it to, so two replicas of the same page never share one ([CRDT package](implementation.html#crdt-package)). A replica that reconnects keeps its number if the session gave it to the same user, even after Editing restarts; an older connection of that replica still open is closed first. Submit edit refuses an operation that carries another number than the one of its replica, or a counter that does not grow past the last one of its replica, unless the operation is already in the log: Editing acknowledges it again if it is the same operation, without checking it again, and closes the connection as malformed otherwise (ADR-02).
- Only a collaborator who has joined can submit edits, and only with a role that may change the content. A Viewer can join to follow the edits and appear in the presence, but cannot submit. Before Join session and Submit edit reach the session, or Page when it opens one, the `AccessLookupService` is asked whether whoever joins can read the content and whoever submits an edit can also change it.
- The presence is the set of users who have the page open: Join session adds the user, and Leave session removes them, as does the end of their connection without one. A user with the page open in two tabs appears once, until the last of the two leaves. The users are listed in the order they came, each keeping their place while one of their tabs stays, so every collaborator sees the same list. The presence is neither stored nor in the session log: it is not content of the page, so no replay and no replica needs it, and after a crash of Editing it would be stale anyway, since the connections are gone and the clients that join again build it anew.
- The session does not merge. Every replica merges concurrent edits on its own with a CRDT of ours, which settles PP-01 ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)), so the `change` carried by an `Edit` is an operation of that CRDT. Submit edit checks that the author has joined the open session, once the role has been checked, then hands the operation to the [Page Block Tree](#page-block-tree), which checks it against its own rules and applies it. The session only records in memory the last counter of the replica, which it can always read again from the log, so the content of the page changes in one aggregate, the Page Block Tree. An accepted operation is appended to the session log, and only then acknowledged to its author and relayed to the other collaborators, both at the same instant ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)). Every collaborator converges to the same content, and no acknowledged edit is dropped except where QA-05 allows it: an edit of a block deleted or joined at the same time, and the losing one of two concurrent updates, or of two concurrent moves, of the same block.
- A closed session accepts no join and no edit. It is closed when its page is deleted, on whichever instance of Editing holds it, and the collaborators learn it from Session Closed itself: the *notify its participants* of the policy is that event, not an in-app notification, which US-10 keeps for invitations and mentions. A join that found the page before its deletion is refused as well, so no session opens again on a deleted page.

| Command | Issued by | Event |
|---|---|---|
| Join session | Collaborator | Session Joined |
| Leave session | Collaborator; policy *when a member is removed or leaves, or the workspace membership is deleted, make them leave the sessions of the workspace* | Session Left |
| Submit edit | Editor | The events of the Page Block Tree |
| Close session | Policy *when a page is deleted, close its editing session and notify its participants* | Session Closed |

### Discussion

```mermaid
classDiagram
  direction LR
  namespace Comment_Thread_aggregate {
    class CommentThread {
      <<Aggregate Root>>
      id: ThreadId
      anchor: Anchor
      workspace: WorkspaceId
      comments: Comment[1..*]
      resolved: Boolean
    }
    class Anchor {
      <<Value Object>>
      page: PageId
    }
    class PageAnchor {
      <<Value Object>>
    }
    class BlockAnchor {
      <<Value Object>>
      block: BlockId
    }
    class Comment {
      <<Entity>>
      id: CommentId
      author: UserId
      text: Markdown
      mentions: Mention[*]
    }
    class Mention {
      <<Value Object>>
      user: UserId
    }
  }
  class CommentThreadRepository {
    <<Repository>>
  }
  class CommentThreadFactory {
    <<Factory>>
    open(anchor, workspace, author, text, mentions) CommentThread
  }
  class MembershipLookupService {
    <<Domain Service>>
    members(users, workspace) UserId[*]
  }
  class PageLookupService {
    <<Domain Service>>
    workspaceOf(page) WorkspaceId
  }
  CommentThread --> Anchor
  Anchor <|-- PageAnchor
  Anchor <|-- BlockAnchor
  CommentThread "1" *-- "1..*" Comment
  Comment --> Mention
  CommentThreadRepository ..> CommentThread : stores
  CommentThreadFactory ..> CommentThread : creates
```

#### Comment Thread

A conversation attached to a page or to one of its blocks (US-09).

- The anchor is fixed when the thread opens and never changes. A page anchor holds a thread on the whole page, a block anchor a thread on one block. Both name the page, because a `BlockId` alone does not tell Discussion which page the block is on, and the threads of a page must be found when it is shown or deleted.
- The workspace of a thread is the one Editing gives for the page of its anchor, never one stated by the client: a member of one workspace could otherwise open a thread on a page of another and pass the membership check (QA-06). Before the factory opens a thread, the `PageLookupService` asks Editing, the owner of the pages, for the workspace of the page; the thread keeps it, since a page never changes workspace, so the later comments and Resolve thread do not ask again.
- A thread is never empty: the `CommentThreadFactory` opens it together with its first comment and the mentions in it.
- A resolved thread accepts no new comments and cannot be resolved again.
- A comment is never blank and holds at most 10 000 characters. It mentions each member once and at most 99 of them, so that with its author Membership is asked about at most 100 users, the most its query takes.
- A mention names a member of the workspace. The members live in Membership, so before the thread or its factory is called, the `MembershipLookupService` is asked whether the author of a comment, every user it mentions and whoever resolves the thread are members, all in one query to Membership ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). A user who is not a member gets, as author or as resolver, the same answer as for a page or thread that does not exist (QA-06), and a comment that mentions a non-member is refused.
- Any member of the workspace posts and resolves, whatever their role: a comment does not
  change the content of the page, so a Viewer can take part in the discussion too.

| Command | Issued by | Event |
|---|---|---|
| Post comment | Collaborator | Comment Posted |
| Resolve thread | Collaborator | — |
| Delete thread | Policies *whenever a page is deleted, delete its comment threads* and *whenever a block is deleted, delete its comment threads* | Thread Deleted |

### Notification

```mermaid
classDiagram
  direction LR
  namespace Notification_aggregate {
    class Notification {
      <<Aggregate Root>>
      id: NotificationId
      recipient: UserId
      subject: Subject
      status: Status
    }
    class Subject {
      <<Value Object>>
      Invitation
      Mention
    }
    class Status {
      <<Value Object>>
      Raised
      Delivered
      Read
    }
  }
  class NotificationRepository {
    <<Repository>>
  }
  Notification --> Subject
  Notification --> Status
  NotificationRepository ..> Notification : stores
```

#### Notification

A message telling one user about an invitation or a mention (US-10).

- The status only moves forward: Raised, then Delivered, then Read.
- Delivery is best effort and may be repeated: delivering an already delivered notification
  changes nothing.
- Only the recipient marks it as read.
- Mentioning oneself raises nothing: the policy fires only when *another* user is mentioned.

| Command | Issued by | Event |
|---|---|---|
| Raise notification | Policies *when MemberInvited then send the invitation* and *when another user is mentioned* | Notification Raised |
| Deliver notification | Policy *notification delivery with best effort* | Notification Delivered |
| Mark as read | User | Notification Read |

### Rules across aggregates

The rules that span more than one aggregate, and the policies that keep them. Between the event
and the reaction the rule does not hold yet: right after Workspace Created, for instance, the
root page may not exist, and the read models must allow for it.

| Rule | Kept by | Traces to |
|---|---|---|
| A new user has a first workspace | *Whenever a user registers, create their first workspace* | US-01, US-02 |
| Losing the main workspace clears it; users may have no workspaces | *On Member Removed, Member Left or Workspace Membership Deleted, clear main if it is the lost workspace* | US-02, US-03 |
| A workspace has an Admin from its creation | *Whenever a workspace is created, accept the creator as Admin* | US-03 |
| A workspace has exactly one root page | *Whenever a workspace is created, create its root page*, plus a unique constraint on the workspace of the root pages in the database of Editing | US-04 |
| Every page block has its sub-page, and every sub-page its page block | *Whenever a page block is inserted, create the sub-page*, before Editing acknowledges the page block; *whenever a page block is deleted, delete the page as well* | US-04 |
| Deleting a workspace deletes everything in it | *Whenever a workspace is deleted, delete its root page*, then the cascade below; *whenever a workspace is deleted, delete its membership* | US-02, PP-05 |
| Deleting a page deletes its content, sub-pages, session and threads | *When a page is deleted, close its editing session*; *whenever a page is deleted, delete its sub-pages*, each page whose parent it is in the page tree; then *whenever a page is deleted, delete its block tree*; *whenever a page is deleted, delete its comment threads* | US-04, US-08, US-09, PP-05 |
| Deleting a block deletes the threads anchored to it | *Whenever a block is deleted, delete its comment threads* | US-09, PP-05 |
| A member who is no longer one stops following the edits | *When a member is removed or leaves, or the workspace membership is deleted, make them leave the sessions of the workspace* | US-03, QA-06 |
| Invited and mentioned users are told | *When MemberInvited then send the invitation*; *when another user is mentioned* | US-10 |

### Roles

Membership owns the roles. The table shows which roles each operation permits. The [Context Map](#context-map) shows which contexts use them and [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) explains how those contexts check access.

| Operation | Context | Admin | Editor | Viewer |
|---|---|---|---|---|
| Rename workspace, Delete workspace | Account | ✓ | | |
| Invite member, Change member role, Remove member | Membership | ✓ | | |
| Leave workspace | Membership | ✓ | ✓ | ✓ |
| Export workspace | Editing | ✓ | | |
| Set title, icon, cover; Submit edit | Editing | ✓ | ✓ | |
| Join session | Editing | ✓ | ✓ | ✓ |

Four more checks read Membership without a role: opening a workspace requires membership, only a member posts a comment or resolves a thread, a mention names a member of the workspace, and only the fellows of a user read their profile.

### Changes from the board

The model refines the board, and these changes are to be carried back to it:

- *Set main workspace* moves to User and runs every time the user opens a workspace. *Switch workspace* with *Workspace Switched* is covered by *Set main workspace* → *Main Workspace Changed*.
- *Rename workspace* → *Workspace Renamed* is added, as US-02 requires.
- *Decline invitation* → *Invitation Declined* settles PP-02, and *Leave workspace* → *Member
  Left* settles PP-03. The sticky *not possible to leave the workspace if you are last Admin*
  becomes an invariant of Workspace Membership.
- The deletion policies of Membership and Discussion, with *Workspace Membership Deleted* and
  *Thread Deleted*, settle PP-05.
- The Editor no longer issues *Delete page*: the Editor deletes the page block, and the policies do the rest.
- *Edits Merged* and the policy *when edits are merged, apply them to the page block tree*
  leave the model: every replica merges on its own, and Submit edit hands each operation to the
  Page Block Tree, which checks and applies it
  ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)).
- *Move page* and *Page Moved* leave the model. Moving a sub-page under a different parent page is not modelled: a page block moves only within the tree of its own page, so its sub-page keeps its parent, and the page tree keeps no order among the sub-pages of a page for a move to change.
