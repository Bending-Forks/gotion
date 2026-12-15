Feature: US-04 Manage pages and blocks

  Scenario: Create nested pages
    Given Alice is an Editor in "Research"
    And she has opened its root page
    When she creates a sub-page named "Experiments" inside it
    And creates a sub-page named "Trial 1" inside "Experiments"
    Then she can open "Experiments" from the root page
    And she can open "Trial 1" from "Experiments"
    And both sub-pages belong to "Research"

  Scenario: Read and update the root page's content
    Given Alice is an Editor in "Research"
    When she adds a text block to its root page
    And opens that page again
    Then she sees the text she added

  Scenario: Copy a sub-page as a link
    Given Alice is an Editor in "Research"
    And "Experiments" is a sub-page of its root page
    When she copies "Experiments" and pastes it in another page
    Then that page shows a link to "Experiments", with its title
    And "Experiments" is still one page, inside the root page

  Scenario: Move a sub-page within its page by cutting and pasting it
    Given Alice is an Editor in "Research"
    And its root page holds "Experiments" between two blocks of text
    When she cuts "Experiments"
    Then "Experiments" stays where it was
    When she pastes it after the second block of text
    Then "Experiments" is after the second block of text, with its content

  Scenario: Delete a page and its descendants permanently
    Given Alice is an Editor in "Research"
    And "Experiments" is a sub-page with content and a sub-page named "Trial 1"
    When she deletes "Experiments"
    Then Gotion asks her to confirm
    When she confirms
    Then "Experiments", "Trial 1" and their content are permanently deleted
    And "Experiments" no longer appears in its parent page
    And undoing the deletion does not bring "Experiments" back

  Scenario: Protect the root page
    Given Alice is an Admin of "Research"
    When she tries to delete its root page without deleting the workspace
    Then Gotion refuses the deletion
    And "Research" still has its root page

  Scenario: A Viewer can read but cannot edit
    Given Bob is a Viewer in "Research"
    When he opens a page in that workspace
    Then he can read its content
    When he tries to change the page's content
    Then Gotion refuses the change
    And the content stays unchanged

  Scenario: Refuse page access by a non-member
    Given Bob does not belong to "Research"
    When he requests one of its pages directly by its identifier
    Then Gotion refuses access
    And reveals no page title, metadata or content
