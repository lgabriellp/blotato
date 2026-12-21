# Simulation

As an administrator, I want to try a conversation before approving it.

**Arrange** Nora saves Pricing for North and simulates a follower named @mia.chen. Each case starts with the same disabled workflow.

1. Match a comment containing “pricing”.
2. Reply publicly with “Sent you a DM!”
3. Ask “What's your email?” privately.
4. Wait for an email address in the follower’s DM.
5. Send <https://example.org/pricing> privately.

## SIM-01 Start with a comment

**Act** Nora simulates “Pricing please”.

**Assert** The first response is “Sent you a DM!” on that comment.

## SIM-02 Continue to the private question

**Act** Nora simulates “pricing”.

**Assert** The public reply comes first.

**Act** Nora advances one interaction.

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

## SIM-05 Revisit an earlier interaction

**Arrange** Nora has reached the private question.

**Act** She replies “mia@example.org”.

**Assert** The guide becomes the current message.

**Act** She goes back one interaction.

**Assert** Her email reply is current again. The later guide is absent.

**Act** She advances again.

**Assert** The guide appears once. Her reply is preserved.

## SIM-06 Change an earlier answer

**Arrange** Nora reached the guide after commenting “pricing” and replying “mia@example.org”.

**Act** She revisits the original comment and replaces it with “hello”.

**Assert** The trigger no longer matches. The earlier completion cannot be approved.

**Act** She restores “pricing”.

**Assert** She must replay the remaining steps before approval.

## SIM-07 Restart the conversation

**Arrange** Nora simulated @leo.park commenting “Pricing please” and replying “leo@example.org”.

**Act** She restarts.

**Assert** The sample follower is @mia.chen and the comment is “pricing”.

**Act** She advances to the email request.

**Assert** Leo’s reply is gone and the guide still awaits a valid email.

## SIM-08 Reject an invalid follower name

**Act** Nora tries to simulate “pricing” as @mia..chen.

**Assert** The conversation cannot advance.

**Act** She corrects the name to @mia.chen and tries again.

**Assert** The public reply belongs to @mia.chen’s comment.
