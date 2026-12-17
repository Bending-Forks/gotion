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
      deleted: Boolean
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
  class RegisterUser {
    <<Factory>>
    create(id, email, hash, name) User
  }
  class EmailAvailability {
    <<Port>>
    isAvailable(email) Boolean
  }
  class Register {
    <<Application Service>>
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
  Register ..> EmailAvailability : checks
  Register ..> RegisterUser : calls
  Register ..> UserRepository : saves
  RegisterUser ..> User : creates
  UserRegistered ..> User : createFirstWorkspace
  User ..> Workspace : creates
```

#### User

The User aggregate holds the credentials for sign-in (US-01) and the ID of the last workspace opened (US-02).

- Register checks the address through the `EmailAvailability` port before hashing the password. Two registrations can both pass that check, so a unique constraint settles the race. The same adapter implements `EmailAvailability` and `UserRepository`. The factory function `RegisterUser` takes the hash and returns the User and User Registered.
- Sign in leaves the User unchanged. Account tracks [failed attempts](implementation.html#invariants) separately and retries the [first workspace policy](#rules-across-aggregates) on success.
- A `PersonName` has two optional parts. Each is trimmed and limited to 100 characters, with no control characters. Users can change their name without raising an event.
- Users can read their own profile and those of their [fellows](analysis.html#ubiquitous-language). Two members qualify, as do a member and an invitee of the same workspace. Two invitations alone do not suffice. If Membership is unavailable, a request that includes anyone else fails with 503. The user's own profile remains available separately.

| Command | Issued by | Event |
|---|---|---|
| Register | Visitor | User Registered |
| Sign in | User | None |
| Change name | User | None |
| Set main workspace | User, on opening a workspace; policy *when the user loses their main workspace, clear it* | Main Workspace Changed |

Opening a workspace requires membership and saves it as main. The active workspace belongs to each client. At sign-in the client opens the saved workspace if available, otherwise the first membership in the [directory](#api-composition). Losing access also triggers this fallback. With no memberships, the user can create a workspace or accept an invitation. Clearing a lost workspace preserves any other workspace opened since.

#### Workspace

A User creates a Workspace without changing the User. Workspace Created identifies the registered creator. A workspace name must be non-blank, contain at most 100 characters and exclude NUL. Only an Admin can rename or delete a workspace. Deletion is final. [Policies](#rules-across-aggregates) remove its membership and pages asynchronously.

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
  PageBlockTreeRepository ..> PageBlockTree : restores from log
  RealTimeEditingSessionRepository ..> RealTimeEditingSession : holds in memory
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

Everyone editing a page shares one session (US-08). When the page is absent from memory, even a single user joining it triggers `Page.openSession`. The session takes its identity and workspace from the page without changing it.

- **Access.** `AccessLookupService` checks read access on join and permission to edit on submission. A Viewer can follow edits and appear in the presence list.
- **Replicas.** Each tab gets a distinct replica number. Editing records its owner per page so the same user can [resume that replica](implementation.html#editing-service) after a disconnect or restart. Only one connection at a time can use the number.
- **Presence.** Users appear once, in arrival order, until their last tab leaves or disconnects. After a crash, clients rebuild the list by rejoining. Replaying old connections would show users who may have left.
- **Edits.** The session checks that a new operation comes from a joined replica and advances its counter. Only the [Page Block Tree](#page-block-tree) changes the content. Each replica merges concurrent edits under the same [CRDT rules](implementation.html#crdt-package) (PP-01, QA-05). Once the log entry commits and any new sub-page exists, Editing acknowledges the edit, then relays it to the other replicas. A retry of the same edit gets the original acknowledgement ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)).
- **Closure.** Deleting the page closes the session and prevents pending joins from reopening it. Participants receive Session Closed over the WebSocket. The notification inbox remains for invitations and mentions (US-10).

| Command | Issued by | Event |
|---|---|---|
| Join session | Collaborator | Session Joined |
| Leave session | Collaborator or policy on loss of workspace access | Session Left |
| Submit edit | Editor | Events of the Page Block Tree |
| Close session | Policy on page deletion | Session Closed |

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

Policies connect aggregates. Their effects can lag behind the initiating command. For example, the directory can list a new workspace before its root page exists.

| Rule | Policy | Traces to |
|---|---|---|
| First workspace | Account handles User Registered after registration commits. If creation fails, the user remains registered and the next successful sign-in retries the policy. | US-01, US-02 |
| Main workspace | Member Removed, Member Left or Workspace Membership Deleted clears main only if it still names the lost workspace. | US-02, US-03 |
| Initial Admin | On Workspace Created, Membership admits the creator as Admin. | US-03 |
| One root page | On Workspace Created, Editing creates the root. A unique constraint prevents a second root in the same workspace. | US-04 |
| Page blocks and sub-pages | Editing creates the sub-page before acknowledging insertion and schedules its deletion when the block disappears. | US-04 |
| Workspace deletion | Membership deletes members and invitations. Editing deletes the root, starting the [page cascade](#event-delivery). | US-02, PP-05 |
| Page deletion | Editing closes the session, deletes the direct children and drops the content. Discussion removes page and block threads independently. | US-04, US-08, US-09, PP-05 |
| Block deletion | Discussion removes threads anchored to the block on receipt of Block Deleted. | US-09, PP-05 |
| Loss of membership | Editing disconnects affected participants from the workspace's sessions. | US-03, QA-06 |
| Invitations and mentions | Notification alerts invitees and mentioned users. Authors receive no alert for mentioning themselves. | US-10 |

### Roles

Membership owns the roles. The table shows which roles each operation permits. The [Context Map](#context-map) shows which contexts use them and [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) explains how those contexts check access.

| Operation | Context | Admin | Editor | Viewer |
|---|---|---|---|---|
| Rename workspace, Delete workspace | Account | ✓ | | |
| Invite member, Change member role, Remove member | Membership | ✓ | | |
| Leave workspace | Membership | ✓ | ✓ | ✓ |
| Export workspace | Editing | ✓ | | |
| Set title, icon, cover; Submit edit | Editing | ✓ | ✓ | |
| Read the page tree, Join session | Editing | ✓ | ✓ | ✓ |

Opening a workspace requires membership. Any member can read its discussions, post, resolve a thread or be mentioned. Users can read their own profile and those of their fellows. Two members are fellows, as are a member and a pending invitee of the same workspace. Two invitations alone do not make their recipients fellows.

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
