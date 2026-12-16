Feature: US-02 Manage workspaces

  Scenario: Create a workspace
    Given Alice is signed in
    And she belongs to no workspace
    When she creates a workspace named "Research"
    Then "Research" appears in her workspace directory
    And she is its first Admin
    And it has exactly one root page

  Scenario: Rename a workspace
    Given Alice is an Admin of "Research"
    When she renames it to "Lab notes"
    Then its members see the name "Lab notes"
    And its pages and memberships stay unchanged

  @export
  Scenario: Download a workspace as Markdown
    Given Alice is an Admin of "Research"
    And Bob has the Editor role in "Research"
    And Bob adds a sub-page named "Notes" to the root page
    When Alice exports "Research"
    Then she receives a ZIP with one Markdown file per page
    And the link from the root page to "Notes" works offline

  @export
  Scenario Outline: Refuse workspace exports by other roles
    Given Alice is an Admin of "Research"
    And Bob has the <role> role in "Research"
    When Bob exports "Research"
    Then Gotion refuses the export and sends no archive

    Examples:
      | role   |
      | Editor |
      | Viewer |

  Scenario: Update the main workspace when switching
    Given Alice belongs to "Research" and "Teaching"
    And her main workspace is "Research"
    When she switches to "Teaching"
    Then "Teaching" becomes her active workspace
    And Gotion remembers "Teaching" as her main workspace

  Scenario: Return to the last opened workspace at login
    Given Alice belongs to "Research" and "Teaching"
    And her main workspace is "Teaching"
    When she signs in again
    Then Gotion opens "Teaching"

  Scenario: Clear the main workspace after losing it
    Given Alice and Bob are Admins of "Research"
    And Bob's main workspace is "Research"
    And Bob also belongs to "Archive" and "Teaching"
    When Alice removes Bob from "Research"
    Then Bob no longer belongs to "Research"
    And Alice remains its Admin
    And Gotion clears Bob's main workspace

  Scenario: Move to the first workspace when the open one is lost
    Given Alice and Bob are Admins of "Research"
    And Bob is working in "Research"
    And his workspace directory lists "Archive" and "Teaching" in that order
    When Alice removes Bob from "Research"
    Then Gotion opens "Archive" for Bob
    And "Archive" becomes his main workspace

  Scenario: Open the first workspace of the directory when no main one is set
    Given Bob has no main workspace
    And his workspace directory lists "Archive" and "Teaching" in that order
    When Bob signs in
    Then Gotion opens "Archive"
    And "Archive" becomes his main workspace

  Scenario: Remove a member from their only workspace
    Given Alice and Bob are Admins of "Research"
    And Bob's main workspace is "Research"
    And Bob belongs to no other workspace
    When Alice removes Bob from "Research"
    Then Bob belongs to no workspace
    And Gotion clears his main workspace
    And he can no longer read or change its pages or take part in its discussions
    And Alice remains its Admin

  Scenario: Refuse opening a workspace the user does not belong to
    Given Alice does not belong to "Research"
    And her main workspace is "Teaching"
    When she tries to open "Research"
    Then Gotion refuses access
    And her main workspace is still "Teaching"

  Scenario: Delete a workspace
    Given Alice is an Admin of "Research"
    And it is her only workspace
    And it is her main workspace
    And the workspace contains pages, discussions and other members
    When she deletes "Research"
    Then the workspace is no longer available to its members
    And Gotion removes its root page, sub-pages, content and discussions
    And Gotion removes its workspace membership
    And Alice belongs to no workspace
    And Gotion clears her main workspace

  Scenario Outline: Refuse workspace administration by other roles
    Given Alice has the <role> role in "Research"
    When she tries to <action> the workspace
    Then Gotion refuses the action
    And the workspace stays unchanged

    Examples:
      | role   | action |
      | Editor | rename |
      | Editor | delete |
      | Viewer | rename |
      | Viewer | delete |
