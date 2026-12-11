Feature: US-06 Edit Markdown blocks

  Background:
    Given Alice is an Editor in "Research"
    And she has opened a page in that workspace

  Scenario: Insert and update a block
    Given the page has no blocks
    When Alice inserts a text block containing "First draft"
    And changes its text to "Reviewed draft"
    Then the page contains one text block with "Reviewed draft"

  Scenario: Reorder blocks
    Given the page has blocks "Question", "Method" and "Result" in that order
    When Alice moves "Result" before "Method"
    Then their order is "Question", "Result", "Method"

  Scenario: Nest a block
    Given the page has blocks "Method" and "Step 1"
    When Alice nests "Step 1" under "Method"
    Then "Step 1" is a child of "Method"

  Scenario: Refuse a cycle in the block tree
    Given "Step 1" is nested under "Method"
    When Alice tries to nest "Method" under "Step 1"
    Then Gotion refuses the move
    And the block tree stays unchanged

  Scenario: Delete a block and its children
    Given "Step 1" and "Step 2" are nested under "Method"
    When Alice deletes "Method"
    Then "Method", "Step 1" and "Step 2" are removed from the page
