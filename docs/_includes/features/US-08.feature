Feature: US-08 Collaborate in real time

  Scenario: See who has the page open
    Given Alice and Bob belong to "Research"
    And Alice has a page open
    When Bob opens the same page
    Then Alice sees Bob's avatar among the connected collaborators
    And Bob sees Alice's avatar
    When Bob leaves the page
    Then Alice no longer sees him among its connected collaborators

  Scenario: Merge concurrent edits
    Given Alice and Bob are Editors with the same page open
    When they edit the same block at the same time
    And Gotion acknowledges both edits
    Then both collaborators see the same merged content
    And Gotion does not silently discard either acknowledged edit
    But an edit to a block that the other one deleted has no effect
    And of two changes to the type or a property of that block, or of two moves of it, only one keeps its effect, the same for both collaborators
    And a change to the type of a block that the other one joined has no effect, while a move of it moves only the blocks nested in it

  Scenario Outline: Keep the edits made while blocks are divided or joined
    Given Alice and Bob are Editors with the same page open
    And the page holds <before>
    When Alice <alice>
    And at the same time Bob <bob>
    And Gotion acknowledges both edits
    Then both collaborators see <after>

    Examples:
      | before                                                                 | alice                             | bob                             | after                                 |
      | the block "Hello world"                                                | divides it before "world"         | types "!" at its end            | the blocks "Hello " and "world!"      |
      | the blocks "Hello" and "world"                                         | joins "world" to the block before | types "!" at the end of "world" | the block "Helloworld!"               |
      | the block "one two three"                                              | divides it before "two"           | divides it before "three"       | the blocks "one ", "two " and "three" |
      | the blocks "red", "green" and "blue", with "blue" moved before "green" | joins "green" to the block before | types "!" at the end of "green" | the blocks "red" and "bluegreen!"     |

  Scenario: Follow edits as a Viewer
    Given Alice is an Editor and Bob is a Viewer in "Research"
    And they have the same page open
    When Alice changes a block
    Then Bob sees the updated content
    When Bob tries to edit that block
    Then Gotion refuses his edit

  Scenario: Close collaboration when a page is deleted
    Given Alice and Bob have a sub-page open
    And Alice is an Editor in its workspace
    When Alice deletes the sub-page
    Then both collaborators learn that the page was deleted
    And Gotion accepts no further edits to it
