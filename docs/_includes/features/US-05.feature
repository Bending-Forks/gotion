Feature: US-05 Customize page metadata

  Scenario: Set a page's title, icon and cover
    Given Alice is an Editor in "Research"
    And "Experiments" is a sub-page in that workspace
    When she changes its title to "Lab notebook"
    And chooses an icon and a cover image link
    Then the page shows that title, icon and cover
    And its page block in the parent page shows the same metadata
    And its content stays unchanged

  Scenario: Remove optional metadata
    Given Alice is an Editor in "Research"
    And a page has an icon and a cover
    When she removes the icon and cover
    Then the page has neither an icon nor a cover
    And its title and content stay unchanged

  Scenario: The others see the new metadata without reloading
    Given Alice and Bob are Editors in "Research"
    And Bob has a page of "Research" open in another window
    When Alice changes the title of "Experiments" to "Lab notebook"
    Then Bob's sidebar shows "Lab notebook" without a reload
