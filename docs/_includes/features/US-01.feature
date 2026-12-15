Feature: US-01 Sign up and sign in

  Scenario: Register with an unused email address
    Given no user has registered with "alice@example.com"
    When Alice registers with that email address and a valid password
    Then Gotion creates her account
    And she gets a first workspace as its Admin

  Scenario: Register with a first and last name
    Given no user has registered with "bob@example.com"
    When Bob registers with that email address, a valid password and the name "Bob Builder"
    Then the members of the workspaces he joins see him as "Bob Builder"
    And a user with no name is seen by their email address

  Scenario: Change the name on the profile
    Given Alice has a registered account
    When she changes her first and last name on her profile
    Then those who share a workspace with her see the new name

  Scenario: Show a profile only to those who share a workspace
    Given Alice and Carol share no workspace, and neither is invited to a workspace of the other
    When Carol asks for the profile of Alice
    Then Gotion shows her neither the name nor the email address of Alice

  Scenario: Refuse an email address already in use
    Given Alice has registered with "alice@example.com"
    When someone tries to register with the same email address
    Then Gotion refuses the registration
    And Alice's account stays unchanged

  Scenario: Sign in with the correct password
    Given Alice has a registered account
    When she signs in with her email address and the correct password
    Then she can access her workspaces

  Scenario: Sign in without any workspace
    Given Alice has a registered account
    And she belongs to no workspace
    When she signs in with her email address and the correct password
    Then Gotion shows an empty workspace directory
    And she can create a workspace or accept a pending invitation
    And no workspace is opened automatically

  Scenario: Refuse an incorrect password
    Given Alice has a registered account
    When she tries to sign in with an incorrect password
    Then Gotion refuses the sign-in
    And she cannot access her workspaces through that attempt
