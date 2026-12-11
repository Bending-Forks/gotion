Feature: US-10 Receive in-app notifications

  Scenario: Receive a workspace invitation
    Given Bob is registered and signed in
    And Alice is an Admin of "Research"
    And Bob is neither a member nor already invited to that workspace
    When Alice invites Bob to "Research"
    Then Bob receives an in-app notification about the invitation

  Scenario: Receive a mention
    Given Alice and Bob belong to "Research"
    When Alice mentions Bob in a comment
    Then Bob receives an in-app notification about the mention

  Scenario: Mention oneself
    Given Alice belongs to "Research"
    When she mentions herself in a comment
    Then Gotion creates no notification for that mention

  Scenario: Mark a notification as read
    Given Bob has received an unread notification
    When he marks it as read
    Then it appears as read when he opens his notifications again
