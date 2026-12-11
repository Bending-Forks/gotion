Feature: US-07 Use native Markdown block types

  Scenario Outline: Write content with a supported block type
    Given Alice is an Editor with a page open
    When she creates a <type> block with <content>
    And opens the page again
    Then the block displays <result>

    Examples:
      | type          | content                   | result                        |
      | text          | **Important**             | the word Important in bold    |
      | heading       | level 2 and text Method   | Method as a level 2 heading   |
      | bulleted list | text First item           | First item with a bullet      |
      | numbered list | text First step           | First step with a list number |
      | to-do list    | text Review, unchecked    | Review with an empty checkbox |
      | code          | print("hello")            | the literal code text         |

  Scenario: Check a to-do item
    Given Alice is an Editor with a page open
    And it contains an unchecked to-do item named "Review"
    When she checks "Review"
    And opens the page again
    Then "Review" is still checked

  Scenario: Change a block's type without losing its discussion
    Given Alice is an Editor with a page open
    And a text block has a comment thread
    When she changes that block into a heading
    Then it stays in the same position in the page
    And its comment thread is still attached to it
