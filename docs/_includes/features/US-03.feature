Feature: US-03 Manage workspace members

  Scenario Outline: Invite a registered user with a role
    Given Alice is an Admin of "Research"
    And Bob is registered with "bob@example.com"
    And Bob is neither a member nor already invited to "Research"
    When Alice invites "bob@example.com" with the <role> role
    Then Bob has a pending invitation to "Research" with that role
    And he does not become a member until he accepts
    When Bob accepts the invitation
    Then he belongs to "Research" with the <role> role
    And the invitation is no longer pending

    Examples:
      | role   |
      | Admin  |
      | Editor |
      | Viewer |

  Scenario: Decline an invitation
    Given Bob has a pending invitation to "Research"
    When he declines it
    Then the invitation is no longer pending
    And he does not become a member of "Research"

  Scenario: Accept an invitation with no workspace
    Given Bob belongs to no workspace
    And he has a pending invitation to "Research" as a Viewer
    When he accepts it
    Then he belongs to "Research" as a Viewer
    And the invitation is no longer pending

  Scenario: Change a member's role
    Given Alice is an Admin of "Research"
    And Bob is a Viewer in that workspace
    When Alice changes Bob's role to Editor
    Then Bob can edit the workspace's pages and blocks

  Scenario: Remove a member
    Given Alice is an Admin of "Research"
    And Bob is an Editor in that workspace
    And Bob's main workspace is "Teaching"
    When Alice removes Bob
    Then Bob no longer belongs to "Research"
    And he can no longer read or change its pages or take part in its discussions
    And "Teaching" remains his main workspace

  Scenario: Leave the only workspace as a Viewer
    Given Alice is an Admin of "Research"
    And Bob is a Viewer in that workspace
    And "Research" is Bob's only workspace and his main workspace
    When Bob leaves "Research"
    Then Bob belongs to no workspace
    And Gotion clears his main workspace
    And he can no longer read its pages or take part in its discussions
    And Alice remains its Admin

  Scenario Outline: Keep at least one Admin
    Given Alice is the only Admin of "Research"
    When she tries to <action>
    Then Gotion refuses the action
    And Alice remains an Admin of "Research"

    Examples:
      | action                        |
      | change her own role to Editor |
      | change her own role to Viewer |
      | remove herself                |
      | leave the workspace           |

  Scenario Outline: Refuse membership administration by other roles
    Given Alice has the <role> role in "Research"
    When she tries to <action>
    Then Gotion refuses the action
    And the workspace membership stays unchanged

    Examples:
      | role   | action                 |
      | Editor | invite a user          |
      | Editor | change a member's role |
      | Editor | remove a member        |
      | Viewer | invite a user          |
      | Viewer | change a member's role |
      | Viewer | remove a member        |
