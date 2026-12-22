# Simulation

As an administrator, I want to try a conversation before approving it.

**Arrange** Nora saves Pricing for North and tests as @mia.chen. Each case starts with the same disabled workflow.

1. Match a comment containing “pricing”.
2. Reply publicly with “Sent you a DM!”
3. Ask “What's your email?” privately.
4. Wait for an email address in the person’s DM.
5. Send <https://example.org/pricing> privately.

## SIM-01 Start with a comment

**Act** Nora simulates “Pricing please”.

**Assert** The first response is “Sent you a DM!” on that comment.

## SIM-02 Continue to the private question

**Act** Nora simulates “pricing”.

**Assert** The public reply comes first.

**Act** Nora opens the new direct message.

**Assert** “What's your email?” is now the current DM. No guide has been sent.

## SIM-03 Wait for a valid email

**Arrange** Nora has reached the private question.

**Act** She replies “hello”.

**Assert** She learns that the reply needs a valid email. She cannot advance to the guide.

## SIM-04 Retry an invalid reply

**Arrange** Nora has reached the private question.

**Act** She replies “mia@”.

**Assert** The conversation keeps waiting.

**Act** She corrects the reply to “Email me at mia@example.org”.

**Assert** The conversation continues with exactly one DM containing the guide.

## SIM-05 Review a test conversation

**Arrange** Nora replied “mia@example.org” and received the guide.

**Act** She opens **Conversations**, checks **Include test conversations** and selects that conversation.

**Assert** One timeline shows the matching comment, public reply, private question, matching email reply and guide. It marks the conversation complete without displaying the email address.

## SIM-06 Try a message that misses the first rule

**Act** Nora posts “hello” in a new test.

**Assert** The timeline explains that the comment needed “pricing”. The test appears under **No conversation started**.

**Act** She posts “pricing” in the same test.

**Assert** The conversation starts. Both attempts are visible and approval still requires the email reply.

## SIM-07 Start another test

**Arrange** Nora tested @leo.park commenting “Pricing please” and replying “leo@example.org”.

**Act** She chooses **Start over**.

**Assert** The composer and thread are empty. The earlier conversation remains in **Conversations** when tests are included.

**Act** She posts “pricing” again.

**Assert** A separate conversation waits for a valid email.

## SIM-08 Reject an invalid test username

**Act** Nora tries to simulate “pricing” as @mia..chen.

**Assert** The conversation cannot advance.

**Act** She corrects the name to @mia.chen and tries again.

**Assert** The public reply belongs to @mia.chen’s comment.
