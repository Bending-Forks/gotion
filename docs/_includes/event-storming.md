## Event Storming

We explored the domain in a ten-step [Event Storming](https://www.eventstorming.com) session. The sections below show how each step added to the model.

The board is on [Miro](https://miro.com/): [Gotion Event Storming](https://miro.com/app/board/uXjVHlfP04g=/).
Each section below links to the frame holding the wall at that step.

The colour of a sticky is its meaning, not decoration. The legend is kept on the board.

<!-- TODO legend: link to the legend on the board, e.g.
[Open the legend on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=WIDGET_ID)
-->

<!-- TODO legend: export the legend as an image and uncomment
![Event Storming legend]({{ '/assets/event-storming/00-legend.png' | relative_url }})
-->

The grammar reads **read model → actor + command → aggregate → domain event** for a
human-driven slice, and **domain event → policy → command → aggregate → domain event** for an
automated one. By the end of step 8 every command must be executed by an actor, triggered by a
policy, or called by an external system. Actor and aggregate are both yellow and are told apart
by size: the actor is the small sticky on its command, the aggregate the large one. Pain points
are pink diamonds, and pivotal events are vertical bars rather than stickies.

### Steps

#### 1. Unstructured Exploration

Each team member wrote the domain events that can happen in the system on orange stickies, in the past tense, and put them on the board without any order and without worrying about duplicates.

<!-- TODO step 1: link to the frame of this step on the board, e.g.
[Open step 1 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 1: export the frame as an image and uncomment
![Step 1, Unstructured Exploration]({{ '/assets/event-storming/01-unstructured-exploration.png' | relative_url }})
-->

#### 2. Timeline

The domain events were organised in the order in which they occur in the business domain, starting from the happy path and branching out from there.

<!-- TODO step 2: link to the frame of this step on the board, e.g.
[Open step 2 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 2: export the frame as an image and uncomment
![Step 2, Timeline]({{ '/assets/event-storming/02-timeline.png' | relative_url }})
-->

#### 3. Pain Points

We went back over the timeline to spot the points that need attention: bottlenecks, manual steps, missing domain knowledge. They are pink diamonds placed on the event they concern, so that a debate never stalls the session.

<!-- TODO step 3: link to the frame of this step on the board, e.g.
[Open step 3 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 3: export the frame as an image and uncomment
![Step 3, Pain Points]({{ '/assets/event-storming/03-pain-points.png' | relative_url }})
-->

#### 4. Pivotal Points

The events where the context or the phase changes are marked with a vertical bar dividing the events before and after. They are the first indicator of bounded context boundaries.

Each pivotal event opens one of the [subdomains](#subdomains) found from the requirements, which
the board thus confirms: User Registered (Identity), Workspace Created (Workspace organisation),
Member Invited (Membership and roles), Page Created and Block Inserted (Page content), Session
Joined (Real-time collaboration), Comment Posted (Discussion), Notification Raised (Notification).

<!-- TODO step 4: link to the frame of this step on the board, e.g.
[Open step 4 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 4: export the frame as an image and uncomment
![Step 4, Pivotal Points]({{ '/assets/event-storming/04-pivotal-points.png' | relative_url }})
-->

#### 5. Commands

The command that triggers each event or flow of events: light blue, written in the imperative, and placed before the event it produces. Where a person in a role issues it, a small yellow actor sits on the command.

<!-- TODO step 5: link to the frame of this step on the board, e.g.
[Open step 5 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 5: export the frame as an image and uncomment
![Step 5, Commands]({{ '/assets/event-storming/05-commands.png' | relative_url }})
-->

#### 6. Policies

The commands left without an actor are executed by an automation policy: an event triggers the command. Purple, worded *when X then Y*, between the event and the command it fires.

<!-- TODO step 6: link to the frame of this step on the board, e.g.
[Open step 6 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 6: export the frame as an image and uncomment
![Step 6, Policies]({{ '/assets/event-storming/06-policies.png' | relative_url }})
-->

#### 7. Read Models

The view over the data that an actor reads before deciding to execute a command: a screen, a report, a notification. Green, placed before the command.

<!-- TODO step 7: link to the frame of this step on the board, e.g.
[Open step 7 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 7: export the frame as an image and uncomment
![Step 7, Read Models]({{ '/assets/event-storming/07-read-models.png' | relative_url }})
-->

#### 8. External Systems

Pink: anything that is not part of the domain being explored, and that either issues a command in or is notified of an event out through a policy. No external system is in scope for Gotion. This step is also the completeness check of the method: by the end of it every command is executed by an actor or triggered by a policy.

<!-- TODO step 8: link to the frame of this step on the board, e.g.
[Open step 8 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=FRAME_ID)
-->

<!-- TODO step 8: export the frame as an image and uncomment
![Step 8, External Systems]({{ '/assets/event-storming/08-external-systems.png' | relative_url }})
-->

#### 9. Aggregates

Commands and events were regrouped into transactional consistency boundaries. Each aggregate is a large yellow sticky that receives commands on its left and produces events on its right. Eight emerged: `User`, `Workspace`, `Workspace Membership`, `Page`, `Page Block Tree`, `Real-time Editing Session`, `Notification`, `Comment Thread`.

[Open step 9 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=3458764685226402556)

<!-- TODO step 9: export the frame as an image and uncomment
![Step 9, Aggregates]({{ '/assets/event-storming/09-aggregates.png' | relative_url }})
-->

#### 10. Bounded Contexts

Finally the aggregates that belong together functionally were grouped, and a boundary was drawn around each group. Those groups are the candidate bounded contexts, and the candidate microservices.

[Open step 10 on the board](https://miro.com/app/board/uXjVHlfP04g=/?moveToWidget=3458764685221195165)

<!-- TODO step 10: export the frame as an image and uncomment
![Step 10, Bounded Contexts]({{ '/assets/event-storming/10-bounded-contexts.png' | relative_url }})
-->

The identified bounded contexts are:

- `Account`: who the user is, and the workspaces they work in (`User`, `Workspace`).
- `Membership`: who belongs to each workspace and with which role (`Workspace Membership`).
- `Editing`: the pages, their content and the real-time editing of a page (`Page`, `Page Block Tree`, `Real-time Editing Session`).
- `Notification`: what reaches the user (`Notification`).
- `Discussion`: the conversation attached to the content (`Comment Thread`).

They are candidates: the design weighs them against the subdomains and settles the
bounded contexts in [Strategic Design](design.html#strategic-design).

### Open pain points

The pain points still open at the end of the session, each traced to the user story or quality
attribute scenario it puts at risk. The architectural ones are settled in an Architecture
Decision Record, the others in the [domain model](design.html#tactical-design); the last column
says where each one was settled. The session also fed back into the requirements: the answers to
PP-02 and PP-03 refined [US-03](#functional-requirements), and the domain model implements them.

The pain points on the board carry no ID, and three are worded more narrowly there: PP-03 asks only about an Admin, PP-04 reads *need to check the role of the user*, and PP-05 covers only a deleted page or block.

| Pain point | Context | Traces to | Settled in |
|---|---|---|---|
| **PP-01** — Where concurrent edits are ordered and merged: a central sequencer in the Editing service, or replicas that merge on their own | Editing | US-08, QA-01, QA-02, QA-05 | [ADR-01](design.html#adr-01-replicas-merge-concurrent-edits-with-our-own-crdt-editing-relays-the-operations) (accepted): replicas merge on their own, with a CRDT of ours, and Editing checks, stores and relays the operations |
| **PP-02** — Whether an invitation expires, and what happens when it is refused | Membership | US-03 | [US-03](#functional-requirements): an invitation does not expire, and the invitee can decline it; modelled in [Workspace Membership](design.html#workspace-membership) |
| **PP-03** — How a member leaves a workspace, given that the last Admin cannot | Membership | US-03 | [US-03](#functional-requirements): any member can leave, except the last Admin; modelled in [Workspace Membership](design.html#workspace-membership) as *Leave workspace* |
| **PP-04** — How Account, Editing and Discussion enforce what Membership holds, the roles for Account and Editing and the membership itself for Discussion: no policy on the board carries them out of Membership | Membership, Account, Editing, Discussion | US-02, US-03, QA-01, QA-06 | What they receive: [Context Map](design.html#context-map); how it reaches them: [ADR-03](design.html#adr-03-editing-keeps-a-local-copy-of-the-roles-account-and-discussion-ask-membership) settles this. Editing keeps a local copy for page access and asks Membership for exports. Account and Discussion ask Membership directly. Notification checks no role, so it is not part of it |
| **PP-05** — What happens to the comment threads of a deleted page, block or workspace, and to the Workspace Membership of a deleted workspace: no policy removes them | Discussion, Membership | US-02, US-04, US-09 | [Rules across aggregates](design.html#rules-across-aggregates): deletion policies |
