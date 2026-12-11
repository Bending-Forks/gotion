Feature: US-09 Discuss content in context

  Scenario Outline: Open a discussion as a Viewer
    Given Bob is a Viewer in "Research"
    And he has a page open
    When he posts "Can we check this?" on <anchor>
    Then a thread opens on <anchor> with his comment
    And the page's content stays unchanged

    Examples:
      | anchor               |
      | the page             |
      | a block of that page |

  Scenario: Reply and mention another member
    Given Alice and Bob belong to "Research"
    And a page has an unresolved comment thread
    When Alice replies in that thread and mentions Bob
    Then the thread contains Alice's reply with a mention of Bob

  Scenario: Resolve a thread as a Viewer
    Given Bob is a Viewer in "Research"
    And a page has an unresolved comment thread
    When Bob resolves it
    Then the thread is marked as resolved
    And Gotion refuses further comments in that thread

  Scenario Outline: Remove discussions when their anchor is deleted
    Given a comment thread is attached to <anchor>
    When an Editor deletes <anchor>
    Then Gotion removes that thread and its comments

    Examples:
      | anchor     |
      | a sub-page |
      | a block    |
