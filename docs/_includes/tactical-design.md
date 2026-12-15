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

The content of one page (US-06, US-07). It is identified by the `PageId` of its page and starts empty together with it. It needs no factory: no command creates it, and the first operation finds it empty and stores it.

The tree is replicated ([ADR-01](#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations)). Every client that has the page open holds a replica and applies its own edits to it at once, and Editing holds the replica that decides what the others get. An edit is an operation of our CRDT, the same package in the client and in Editing ([ADR-04](#adr-04-editing-runs-on-nodejs-with-the-crdt-of-the-client-the-other-services-on-go)): insert, update, move or delete a block, join a block to the one before it, or edit the text of a block. The text of the whole page is one sequence of characters, where each block has a marker and owns the characters after it, so `BlockContent` holds every field of a block but its text. Editing takes the operations of a page one at a time. For each one it checks the rules below and applies the operation to its replica in one step, since some rules can be told only on a replica that holds the operation, then appends it to the session log ([ADR-02](#adr-02-editing-acknowledges-an-operation-once-it-is-in-a-durable-log)) before it takes the next; the ack, the relay and the events wait for the append. The check therefore always runs on a replica that holds every operation accepted so far: only the snapshots of the tree lag behind the log, not the replica in memory. If the append fails, the replica holds an operation the log does not, so Editing discards the tree in memory, as when another instance has extended the log, and rebuilds it from the log.

The rules fall into two groups, by how they can be broken.

**Kept by the CRDT.** Two concurrent operations, each valid on the replica of its author, can break these rules only together, and each one passes the check even on a replica that holds the other. Editing cannot refuse either of them, so the CRDT keeps the rules on every replica by construction:

- The blocks form an ordered tree: every block has exactly one parent, the page or another block, and a position among its siblings, given by its position key and, between equal keys, by the order of the markers in the sequence ([CRDT package](implementation.html#crdt-package)). A block divided from another takes its key, so the blocks divided from one block, at once or not, follow the order of their text, and two blocks inserted at the same position at once end up in the same order on every replica.
- Deleting a block deletes the blocks nested in it, including a block moved under it at the same time whose move reaches the log before the deletion. A later move under it is refused (see below).
- Of two concurrent updates of the same block, every replica keeps the one with the greater identity, so the block ends with one type and one content everywhere ([CRDT package](implementation.html#crdt-package)). Of two concurrent moves of the same block, likewise, every replica keeps the one with the greater identity, so the block ends in one place everywhere.
- Joining a block takes it out of the tree and shows its characters, those typed meanwhile included, at a join point in the text of the block before ([ADR-11](#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)). A concurrent update of the joined block has no effect. The blocks nested in it take its place, those inserted or moved under it at the same time included, wherever a concurrent move puts it. A join to a block deleted at the same time is deleted with it, its text included.
- A code block shows its text plain, and a page block has no text. Since the text of the page is one sequence, a concurrent style can reach the characters of a code block, and a concurrent insertion can put characters after the marker of a page block: every replica ignores the styles of the characters of a code block, and gives the characters after the marker of a page block to the block of the nearest marker before them in the sequence that is not the marker of a page block. Editing writes the Markdown of BR-03 the same way.
- The styles are marks over the characters, so a character typed inside a mark at the same time takes its style, and of the marks of one style that cover a character the one with the greatest identity wins. Two concurrent marks can leave a bold, italic or strikethrough over part of an inline code, which the editor never makes and Markdown cannot write: every replica keeps both styles, and Editing leaves the other style out of the Markdown of BR-03 ([CRDT package](implementation.html#crdt-package)).

**Checked by Editing.** An operation can break these rules on a replica that holds every operation accepted before it, even when its author had not seen them. Editing refuses it before any other replica sees it, together with the later operations of the same author that build on it, and the author reverts them:

- The type of a block is the subtype of its `BlockContent`, and each subtype holds only the fields its type needs. The text is written out as Markdown (BR-03), so a heading also has its level, from 1 to 6 as in Markdown. A to-do has its checkbox, and a page block holds only its sub-page, so no other block can refer to one. A code block may name its language in one word, the one written after the opening fence of a Markdown code block (`python`). Editing refuses a field that the type does not have and a value out of its range, such as a heading of level 7.
- The editor of the client works on styled text, not Markdown, so Editing refuses a style that Markdown cannot express, and the Markdown of BR-03 loses nothing but the style that two concurrent marks may leave over part of an inline code, as the rules above say (see [Editing client](implementation.html#editing-client)).
- Update block can turn a block into another type by replacing its content. The block keeps its `BlockId`, its place in the tree and the comment threads anchored to it. Page blocks are the exception: no block becomes a page block and a page block becomes nothing else, because a sub-page is created and deleted only by inserting and deleting its page block. For the same reason, Editing refuses a page block inserted with the `PageId` of a page that already exists, in any workspace, or of a page block that the tree holds or held, since deleting the page block deletes that page. It also refuses a page block whose `PageId` is not a UUID in lower case, which no page can have. The pages are not in the tree, so Submit edit checks on them that the page does not exist before it hands the operation to the tree. Two pages, on two instances of Editing, can pass that check with the same `PageId` before the policy creates the sub-page, so the append of a page block also claims its `PageId` in a table whose unique key refuses a second claim, and the second page block is refused before its ack. A page block holds nothing but its sub-page, which never changes, so Editing also refuses any update of a page block.
- Join block keeps the marker of the joined block and leaves, at the end of the text of the block before, a join point where its characters are shown ([ADR-11](#adr-11-joining-a-block-leaves-a-join-point-in-the-text-of-the-block-before)). The join point is placed like a character, so one after the marker of a page block goes to the block before, and one with no such block before it has no effect. Editing refuses joining a page block, a join point with no block before it that holds text, joining a block that is already joined, and a join whose join point would land in the text of the joined block itself, directly or through other joins. Like a move that closes a cycle, the replica reports such a join, which is how Editing tells that it must refuse it.
- Edit text deletes characters only: Editing refuses a deletion that covers a marker, or an identity that is not a character of the page.
- A block cannot be nested under itself or one of its descendants. Editing refuses a move that would put it there, also when a concurrent move made it so (A under B while B goes under A): of the two, the move that reaches Editing first stays. Until the refusal reaches its author, the replica of the author orders the moves by their timestamps and the one that would close the cycle has no effect, after Kleppmann et al., "A highly-available move operation for replicated trees"; the tree reports that move, which is how Editing tells that it must refuse. The refusal comes before the acknowledgement, so no acknowledged move loses its effect to a cycle and QA-05 needs no exception for cycles. Ordering the moves by timestamp alone would let a move that reaches Editing later with a smaller timestamp take away the effect of a move already acknowledged.
- Editing refuses an update, a move, a deletion or a join of a block that is deleted or nested in a deleted block, and the insertion or the move of a block under one: a page block that came back after Block Deleted would have lost its sub-page. Text typed in a deleted block is not refused: it stays in the block, hidden. Dividing the text of a deleted block is refused: an insertion whose marker takes characters or join points from the text of a block that is deleted, nested in a deleted block or joined to one would show that text again after its Block Deleted. Characters already deleted count as well, since text typed right after them at the same time would go to the new block. An insertion whose marker takes none of them, such as Enter at the start of the block that follows a deleted one in the sequence, is accepted, and so is a division that reaches Editing before the deletion: the new block keeps its text, and Block Deleted goes out only for the deleted block. Text typed at the end of a deleted block at the same time as a block inserted right after it can still land after the new marker, as two insertions at the same place do, and show in the new block: refusing that insertion as well would leave no place for a block between a deleted block and the next one.

**Events come from the effect of an operation, not from the operation.** Editing derives them from what the operation changed on its replica, so a move that has no effect emits no Block Moved. The two refusals above keep out of the log any move that has no effect because of a cycle and any update, move, deletion or join inside a deleted block, so a later operation never changes the effect of an earlier one, even with a smaller timestamp, and no event has to be corrected.

- Block Deleted is emitted for every deleted block, because Discussion deletes the threads anchored to it. It lists the page blocks removed with it, so that every sub-page underneath is deleted, not only the top one. A joined block is deleted once its text is, with the block that shows it, or once it is joined to a block already deleted, which Editing does not refuse.
- Block Inserted and Block Moved are emitted only for page blocks. The policy on Page follows Block Inserted; no policy follows Block Moved, since a page block moves only within its page and its sub-page keeps its parent ([Page](#page)). The edits of the other blocks stay in the session log.

A new block type is a new subtype of `BlockContent` and its rendering, both inside Editing, with no change to any other aggregate or context (QA-09). The content is saved as the name of its type plus its fields, so a new type needs no change to the persistence schema, as long as its edits fit the generic operations of the CRDT (ADR-01).

| Command | Issued by | Event |
|---|---|---|
| Insert block | Collaborator, as an operation through *Submit edit* | Block Inserted, for a page block |
| Update block | Same | None: the operation stays in the session log |
| Move or nest block | Same | Block Moved, for a page block that moved, which no policy follows |
| Delete block | Same | Block Deleted |
| Join block | Same | Block Deleted, for each block whose text the join shows in a block already deleted: the joined block and the blocks whose text shows in it; otherwise none: the threads of the joined block keep their anchor and show on the block that shows its text |
| Edit text | Same | None: the operation stays in the session log |
| Delete block tree | Policy *whenever a page is deleted, delete its block tree*, once its sub-pages are deleted | None: the sub-pages of the page are found in the page tree ([Page](#page)) |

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

The roles live in Membership, but most of the commands that need them belong to other contexts.
The table states which role each command requires; the relations that carry them are in the
[Context Map](#context-map), and how the roles reach the other contexts is settled by [ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership).

| Command | Context | Admin | Editor | Viewer |
|---|---|---|---|---|
| Rename workspace, Delete workspace | Account | ✓ | | |
| Invite member, Change member role, Remove member | Membership | ✓ | | |
| Leave workspace | Membership | ✓ | ✓ | ✓ |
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
