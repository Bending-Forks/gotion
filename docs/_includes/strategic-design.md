## Strategic Design

### Bounded Contexts

The bounded contexts are the ones drawn at [step 10 of the Event Storming](analysis.html#10-bounded-contexts),
and each implements one or more of the [subdomains](analysis.html#subdomains) found in the
analysis. Two of them hold two subdomains each.

| Bounded context | Subdomains | Aggregates |
|---|---|---|
| Account | Identity, Workspace organisation | `User`, `Workspace` |
| Membership | Membership and roles | `Workspace Membership` |
| Editing | Page content, Real-time collaboration | `Page`, `Page Block Tree`, `Real-time Editing Session` |
| Discussion | Discussion | `Comment Thread` |
| Notification | Notification | `Notification` |

Editing keeps page content and real-time collaboration together because an edit merged by the session turns at once into commands on the Page Block Tree; splitting them would put a network hop inside the path to the ack that QA-01 bounds at 500 ms (p95). Account keeps identity and workspace organisation together because a user's first workspace is created when the user registers, and the main workspace belongs to the user. Account therefore mixes a generic subdomain with a supporting one: if identity is covered by an existing component, Account is where it plugs in.

### Context Map

The context map shows how the five bounded contexts depend on each other. In each relation the downstream context (**D**) depends on the model of the upstream context (**U**). Each end is labelled with its integration pattern. The fill of each context shows the type of the [subdomains](analysis.html#subdomains) it implements. Account is half generic (identity) and half supporting (workspace organisation).

![Context map of Gotion]({{ '/assets/context-map/context-map.svg' | relative_url }})

The map is kept as code, in [Context Mapper](https://contextmapper.org)'s
language: [`gotion.cml`]({{ '/assets/context-map/gotion.cml' | relative_url }}) is the source, and
`assets/context-map/render.sh` regenerates the picture from it.

| Upstream | Downstream | Patterns | What crosses the boundary |
|---|---|---|---|
| Account | Membership | OHS, PL → CF | Workspace Created (*accept the creator as Admin*), Workspace Deleted (*delete its membership*); on request, the `UserId` registered with an email address (*invite member*) |
| Account | Editing | OHS, PL → CF | Workspace Created (*create its root page*), Workspace Deleted (*delete its root page*) |
| Membership | Account | OHS, PL → CF | The roles: only an Admin renames or deletes a workspace; opening a workspace requires membership; only the users who share a workspace read each other's profile. Member Removed, Member Left and Workspace Membership Deleted clear a lost main workspace |
| Membership | Editing | OHS, PL → ACL | Whether a user may read or change the content and whether they may export the workspace |
| Membership | Discussion | OHS, PL → CF | Who is a member: only members post, resolve and are mentioned, whatever their role |
| Membership | Notification | OHS, PL → ACL | Member Invited (*send the invitation*) |
| Editing | Discussion | OHS, PL → CF | Page Deleted, Block Deleted (*delete its comment threads*); on request, the workspace of a page (*open a thread*) |
| Discussion | Notification | OHS, PL → ACL | Comment Posted (*notify the mentioned user*) |

Membership shares the roles through the events that change them: Member Joined, Member Role Changed, Member Removed, Member Left and Workspace Membership Deleted. Editing listens to all of them. Account listens to Member Removed, Member Left and Workspace Membership Deleted to clear a main workspace the user has lost. Account and Discussion read the roles and the members through queries instead (see ADR-03).

The same two people build all five contexts, so from a team point of view every relation would be a partnership. The map shows customer-supplier relations anyway, because each context becomes its own microservice, versioned separately.

- **Upstream, open-host service with a published language (OHS, PL).** Every upstream publishes its events in a format kept separate from its internal model, so it can change the model without breaking the contexts downstream. The events carry identities (`UserId`, `WorkspaceId`, `PageId`, `BlockId`) as plain values. For calls between contexts, Account's open-host service also answers one query, synchronously, in the same published language: which user is registered with an email address, which Membership asks before adding an invitation. Membership also answers who shares a workspace with a profile reader (fellows). Its other queries include the role of a user in a workspace, which Account and Editing ask, and which of a set of users are members of a workspace, which Discussion asks. Editing's answers one: the workspace of a page, which a `PageId` does not tell and Discussion asks when it opens a thread. The gateway also queries Membership for a user's workspace identities, roles and pending invitations, and Account for their names and the user's main workspace, to compose the [Workspace directory](#api-composition).
- **Downstream conformist (CF): it uses the events as they are.** Both consume workspace IDs. Membership also needs the creator ID from Workspace Created, and Membership takes the `UserId` returned by the user lookup as it is. Discussion only needs the identities in Page Deleted and Block Deleted, who is a member, which it asks Membership, and the workspace of a page, which it asks Editing. Account uses the roles with the names Membership gives them.
- **Downstream anticorruption layer (ACL): it translates the events into its own terms.** Notification turns Member Invited and Comment Posted into its own `Subject` (an invitation, a mention), so it never needs to know the models of Membership and Discussion. For page access, Editing translates roles into read or change permission. Export requires a separate Admin check. Editing holds a core subdomain, which is where an anticorruption layer pays off most, and with it a new role only changes the translation, not the Editing model.

Account and Membership depend on each other: Account tells Membership when a workspace is created or deleted and which user an email address belongs to, and Membership sends the roles back; each one also queries the other while it runs a command (ADR-03). This is the tightest coupling on the map. If the two contexts keep changing together, this is the first place to look.

[ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) settles how roles and membership reach the other contexts (PP-04). For page access, Editing consults a local copy fed by events and asks Membership when neither a local grant nor a cached denial exists. For an export it always asks Membership, since only an Admin may export. Account and Discussion ask Membership on each command that needs it. Notification reacts to Member Invited without checking a role or membership.
