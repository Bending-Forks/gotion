## Tactical Design

### Building blocks

Each bounded context has its own model, drawn as a UML class diagram with the DDD stereotypes `Aggregate Root`, `Entity`, `Value Object`, `Repository`, `Factory`, `Domain Service` and `Domain Event`. A box groups the classes of one aggregate. Repositories persist aggregate state. Editing holds live sessions in memory and rebuilds page content from snapshots and the session log. Factories enforce creation rules. Of the domain events, the diagrams draw only User Registered: it is what makes Account create the first workspace of a new user on its own, with no command from the user (US-01). The other events are listed in the command table of the aggregate that emits them.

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

A Workspace Membership records the members, their roles and the pending invitations for one `WorkspaceId` (US-03).

- The factory makes the creator the first Admin. Changing a role, removing a member or leaving must preserve at least one Admin. The aggregate checks this before each change, so the board's last-Admin rule is an invariant.
- Each member has one role. Only Admins can invite users, change roles or remove members. Leaving or removal can cost a user their last workspace.
- Invite member checks the Admin's role, then uses `UserLookupService` to look up the invitee's email in Account. The aggregate accepts a registered user who is neither a member nor already invited. The Admin chooses the role. The invitee receives an in-app notification (US-10).
- An invitation is an immutable value object. Each user can have only one pending invitation per workspace. It never expires. Only the invitee can accept or decline. Acceptance grants the chosen role. Either answer ends the invitation.

| Command | Issued by | Event |
|---|---|---|
| Create workspace membership | Policy on Workspace Created, via the factory | Member Joined |
| Invite member | Admin | Member Invited |
| Accept invitation | Invitee | Member Joined |
| Decline invitation | Invitee | Invitation Declined |
| Change member role | Admin | Member Role Changed |
| Remove member | Admin | Member Removed |
| Leave workspace | Member | Member Left |
| Delete workspace membership | Policy on Workspace Deleted | Workspace Membership Deleted |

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

- **Identity.** A page UUID carries no workspace information. Editing stores the workspace on each page. It never changes, so Discussion can look it up once when opening a thread.
- **One root per workspace.** The Page aggregate has two permanent forms. Only a `RootPage` has no parent. Workspace Created triggers its creation with a fresh UUID. Until then the tree can be empty. A unique index prevents a second root. Only Workspace Deleted can remove it.
- **One parent per sub-page.** The parent's `createSubPage` builds a separate `SubPage` in the same workspace using the UUID from the new page block. The parent stays unchanged. Moving a block within its page preserves both the parent and the unordered set of children.
- **Creation.** After logging a page block, Editing runs the Block Inserted policy before the ack and relays so collaborators can open the child. If creation fails, replay repairs the missing child before the page reopens. If deletion wins the lock on the parent, creation ends without a child. Otherwise the cascade finds it.
- **Permanent deletion (US-04).** Removing a page block schedules deletion after the relays. Editing waits for Kafka to acknowledge Page Deleted before removing the child so a crash leaves the deletion recoverable. The child can briefly outlive its block.
- **Descendants.** Page Deleted triggers an asynchronous [cascade](#event-delivery). Editing signals session closure, removes direct children and drops content. Each child's event continues the cascade. Stored parent IDs also find children whose blocks disappeared before an interrupted deletion. The in-memory Page Block Tree would miss them and may belong to another instance.
- **Metadata.** A page owns its plain-text title, optional icon and optional cover. The client draws recognized Lucide icons. A cover uses an image URL because no story requires uploads. Each page block reads the metadata from the [page tree](#editing-1) by ID. Changes require no update to the block, avoiding a cycle between the two aggregates.
- **Permission.** Before replacing metadata, `AccessLookupService` checks for permission to change content under [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership).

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

A Comment Thread starts with one comment and a fixed anchor (US-09).

- Both page and block anchors identify the page. A `BlockId` alone cannot locate its page when Discussion lists or deletes threads.
- At creation, `PageLookupService` asks Editing for the page's workspace. Trusting a client-supplied workspace would let a member post on another workspace's page (QA-06). A page never changes workspace, so the thread stores the workspace ID for later replies and resolution. Discussion does not verify that the block exists.
- Any member, including a Viewer, can post or resolve because comments leave page content unchanged. Resolution is final and closes the thread to replies.
- A comment must contain nonblank text, at most 10,000 characters, with no NUL. It can mention up to 99 distinct members, leaving room for the author in Membership's 100-user query.
- `MembershipLookupService` checks the author and mentions together or the member resolving the thread ([ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership)). A non-member gets the same response as for a missing page or thread (QA-06). Mentioning a non-member invalidates the comment.

| Command | Issued by | Event |
|---|---|---|
| Post comment | Collaborator | Comment Posted |
| Resolve thread | Collaborator | — |
| Delete thread | Policy on Page Deleted or Block Deleted | Thread Deleted |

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

An invitation or mention raises a notification for its recipient (US-10). Mentioning yourself raises none.

- Delivery is best effort. Listing notifications advances Raised to Delivered.
- Only the recipient can mark a notification as Read, even directly from Raised. Repeating either action has no effect. The events below describe local state changes. Notification publishes none of them.

| Command | Issued by | Event |
|---|---|---|
| Raise notification | Policy on Member Invited or Comment Posted with mentions | Notification Raised |
| Deliver notification | Recipient lists notifications | Notification Delivered |
| Mark as read | Recipient | Notification Read |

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

Membership owns the roles. The [Context Map](#context-map) shows who uses them and [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) explains how services check them.

| Operation | Context | Admin | Editor | Viewer |
|---|---|---|---|---|
| Rename workspace, Delete workspace | Account | ✓ | | |
| Invite member, Change member role, Remove member | Membership | ✓ | | |
| Leave workspace | Membership | ✓ | ✓ | ✓ |
| Export workspace | Editing | ✓ | | |
| Set title, icon, cover and Submit edit | Editing | ✓ | ✓ | |
| Read the page tree, Join session | Editing | ✓ | ✓ | ✓ |

Any member can open the workspace, read and post comments, resolve threads and receive mentions. Users can read their own profile and those of their fellows. Two users are fellows if they share a workspace as members or as a member and an invitee. Two pending invitations alone do not qualify.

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
