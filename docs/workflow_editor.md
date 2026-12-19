# Workflow editing

As an administrator, I want to change a conversation without losing the last saved version.

**Arrange** Nora manages North. For editing cases, she saves Pricing version 1 with these steps.

1. Match comments containing “pricing”.
2. Reply publicly with “Sent you a DM!”
3. Ask “What's your email?” by DM.
4. Wait for a valid email in the follower’s reply.
5. Send <https://example.org/pricing> by DM.

## WF-01 Save a first version

**Arrange** North has no automations yet.

**Act** Nora starts an automation and names it Pricing.

**Assert** No trigger or keyword is selected. She cannot add an action or save yet.

**Act** Nora chooses to start when a comment is received.

**Assert** The comment keyword is blank and required.

**Act** Nora enters “pricing”.

**Assert** A first action is required.

**Act** Nora adds the public reply “Thanks!”

**Assert** Pricing can now be saved.

**Act** Nora saves.

**Assert** Version 1 is disabled, unapproved and ready to simulate.

**Act** Nora simulates “pricing”.

**Assert** The only response is “Thanks!”

## WF-02 Require a workflow name

**Act** Nora replaces the name with spaces and tries to save.

**Assert** Saving fails. Version 1 remains named Pricing.

## WF-03 Discard changes

**Act** Nora changes the public reply to “On its way!”

**Assert** The draft uses “On its way!” while version 1 still says “Sent you a DM!”

**Act** Nora discards the edit.

**Assert** Version 1 still replies “Sent you a DM!”

## WF-04 Protect another edit

**Act** Nora changes the public reply to “On its way!”

**Arrange** Another administrator saves “Check your inbox!” as version 2.

**Act** Nora tries to save her edit of version 1.

**Assert** Saving fails. Version 2 retains “Check your inbox!”

## WF-05 Remove a question and its follow-ups

**Act** Nora requests removal of the email question.

**Assert** She learns that a follow-up will also be removed.

**Act** Nora confirms.

**Assert** Only the comment trigger and public reply remain.

## WF-06 Remove a wait and keep the question

**Act** Nora confirms removal of the email wait.

**Assert** The trigger, public reply and private question remain. The guide is removed.

## WF-07 Remove the starting trigger

**Act** Nora confirms removal of the comment trigger.

**Assert** No trigger or keyword is selected. Nora must choose a new trigger before adding an action or saving.

**Act** Nora discards it.

**Assert** All five saved steps remain.

## WF-08 Require an action after a wait

**Act** Nora removes the guide message.

**Assert** The email wait lacks a follow-up. Saving is blocked.

**Act** Nora adds a DM saying “Thanks for your email!” and saves.

**Assert** Version 2 ends with the new DM after the email wait.

## WF-09 Limit workflow name length

**Act** Nora tries to save an 81-character name.

**Assert** Version 1 remains unchanged.

**Act** Nora shortens the name to 80 characters and saves.

**Assert** Version 2 retains the complete 80-character name.

## WF-10 Change an action without losing its text

**Arrange** Nora starts a new workflow that replies “Welcome!” publicly to a “join” comment.

**Act** Nora changes the response to a DM and saves.

**Assert** The saved response is still “Welcome!”

**Act** Nora simulates “join”.

**Assert** “Welcome!” arrives privately. There is no public reply.

## WF-11 Set the reply deadline for each version

**Arrange** Nora sets a seven-day reply window for Pricing, approves it after simulation and enables it. Mia comments “pricing” and receives the email request.

**Act** Nora edits Pricing, sets a one-day reply window, saves, simulates, approves and enables the new version.

**Assert** Mia keeps her original seven-day deadline.

**Act** Leo comments “pricing” that afternoon.

**Assert** Leo receives the question with one day to reply.

**Act** Two days later, Mia replies “mia@example.org” and Leo replies “leo@example.org”.

**Assert** Only Mia receives the guide. Leo’s conversation has expired.

## WF-12 Complete each step before extending the conversation

**Act** Nora chooses to start with a comment but leaves the keyword blank.

**Assert** She must enter a keyword before adding a response.

**Act** Nora enters “pricing” and chooses to reply publicly.

**Assert** She can type her reply immediately. Until she supplies text she cannot add another response or trigger.

**Act** Nora enters “Sent you a DM!”

**Assert** She can add another response or wait for a comment or DM from the same follower.
