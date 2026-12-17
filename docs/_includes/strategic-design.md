## Strategic Design

### Bounded Contexts

The five contexts from [step 10 of Event Storming](analysis.html#10-bounded-contexts) cover seven [subdomains](analysis.html#subdomains).

| Bounded context | Subdomains | Aggregates |
|---|---|---|
| Account | Identity, Workspace organisation | `User`, `Workspace` |
| Membership | Membership and roles | `Workspace Membership` |
| Editing | Page content, Real-time collaboration | `Page`, `Page Block Tree`, `Real-time Editing Session` |
| Discussion | Discussion | `Comment Thread` |
| Notification | Notification | `Notification` |

[Decomposition](#decomposition) explains why Account and Editing each combine two subdomains.

### Context Map

An upstream context (U) exposes an open-host service (OHS) with a published language (PL) of queries and events. A downstream context (D) uses those terms directly as a conformist (CF) or translates them through an anticorruption layer (ACL). Colours show subdomain types. Account combines generic identity with supporting workspace organisation.

![Context map of Gotion]({{ '/assets/context-map/context-map.svg' | relative_url }})

The [Context Mapper](https://contextmapper.org) source is [`gotion.cml`]({{ '/assets/context-map/gotion.cml' | relative_url }}). The arrows show dependencies between services. One team owns both ends of each relationship.

| Upstream | Downstream | Pattern | What the downstream context uses |
|---|---|---|---|
| Account | Membership | CF | Workspace Created supplies the workspace and first Admin IDs. Workspace Deleted removes membership. Invitations need a user ID by email. |
| Account | Editing | CF | Workspace Created and Workspace Deleted create and remove the root page. |
| Membership | Account | CF | Roles govern workspace commands. Fellows determine profile visibility. Member Removed, Member Left and Workspace Membership Deleted clear a lost main workspace. |
| Membership | Editing | ACL | Membership events become read or change access. Export requires a fresh Admin check. |
| Membership | Discussion | CF | Membership of authors and mentioned users, regardless of role. |
| Membership | Notification | ACL | Member Invited becomes an invitation subject. |
| Editing | Discussion | CF | A page lookup identifies the workspace. Page Deleted and Block Deleted remove affected threads. |
| Discussion | Notification | ACL | Comment Posted becomes a mention subject for each mentioned user. |

[ADR-03](#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) resolves PP-04. Account and Discussion query Membership. Editing checks local grants and cached denials before asking for page access. A local grant cannot distinguish an Admin from an Editor. The gateway combines memberships and pending invitations in the [Workspace directory](#api-composition).
