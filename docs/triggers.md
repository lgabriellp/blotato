# Triggers

As an administrator, I want only qualifying messages to start a conversation.

**Arrange** Nora tests each rule separately on North. A matching comment gets the public reply “Thanks!” A matching DM gets the private reply “Welcome!” Neither reply starts another conversation.

## TRG-01 Keep one starting trigger

**Arrange** Nora has a comment rule for “pricing”.

**Act** She tries to add an independent DM trigger to the same automation.

**Assert** The comment remains the only starting trigger. A separate automation is required for the DM.

## TRG-02 Require a comment keyword

**Act** Nora tries to save the comment rule with a blank keyword.

**Assert** Saving fails because a keyword is required.

## TRG-03 Require a first action

**Act** Nora tries to save the “pricing” trigger without its public reply.

**Assert** Saving is blocked until she adds an action.

**Act** Nora adds “Thanks!” and saves.

**Assert** The rule is ready to simulate.

## TRG-04 Match a keyword regardless of case

**Arrange** Nora sets the comment keyword to “pricing”.

**Act** She simulates “Send PRICING please”.

**Assert** The comment receives “Thanks!” once.

## TRG-05 Ignore unrelated comments

**Arrange** Nora sets the comment keyword to “pricing”.

**Act** She simulates “Hello”.

**Assert** No reply is sent.

## TRG-06 Accept any nonempty DM

**Arrange** Nora sets no DM filters.

**Act** She simulates “Hello”.

**Assert** The follower receives “Welcome!” privately.

## TRG-07 Require an email alongside a keyword

**Arrange** Nora requires both “guide” and an email in the starting DM.

**Act** She simulates “Send the guide”.

**Assert** No reply is sent because the email is missing.

## TRG-08 Match both DM conditions

**Arrange** Nora requires both “guide” and an email in the starting DM.

**Act** She simulates “Send the GUIDE to mia@example.org”.

**Assert** The follower receives “Welcome!” once.

## TRG-09 Limit keyword length

**Act** Nora tries to save a 61-character comment keyword.

**Assert** The rule stays unsaved.

**Act** She shortens the keyword to 60 characters and saves.

**Assert** All 60 characters are preserved.

## TRG-10 Require a keyword alongside an email

**Arrange** Nora requires both “guide” and an email in the starting DM.

**Act** She simulates “My email is mia@example.org”.

**Assert** No reply is sent because “guide” is missing.

## TRG-11 Match an email without a keyword

**Arrange** Nora requires only an email in the starting DM.

**Act** She simulates “Reach me at mia+shop@example.org”.

**Assert** The follower receives “Welcome!” once.

## TRG-12 Match a DM keyword without an email

**Arrange** Nora requires only “guide” in the starting DM.

**Act** She simulates “Can I have the guide?”

**Assert** The follower receives “Welcome!” once.

## TRG-13 Reject a blank DM

**Arrange** Nora sets no DM filters.

**Act** She simulates a DM containing only spaces.

**Assert** The conversation cannot start until she supplies a message.

## TRG-14 Continue one conversation across comments and DMs

**Arrange** Nora sets a “pricing” comment to receive “DM your email” publicly. A valid email by DM prompts “Comment guide for your link”. A “guide” comment gets a public reply and the guide privately.

**Act** Mia comments “pricing” and sends “mia@example.org” by DM.

**Assert** She sees the public request and then receives the private instructions.

**Act** Mia comments “thanks”.

**Assert** The conversation keeps waiting.

**Act** Mia comments “guide”.

**Assert** Only the new comment gets the public confirmation. Mia receives the guide once.
