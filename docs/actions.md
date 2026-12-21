# Actions

As an administrator, I want to control who receives each reply and when.

**Arrange** Nora defines a new automation for each case. It starts with a comment containing “pricing” unless she chooses a DM instead. Nora enables the rule before Mia interacts with it. The guide is <https://example.org/pricing>.

## ACT-01 Reply publicly before sending a DM

**Arrange** Nora configures the public reply “Sent!” followed by a DM containing the guide.

**Act** Mia comments “pricing”.

**Assert** Her comment receives “Sent!” first.

**Assert** Only Mia then receives the guide by DM.

## ACT-02 Keep incoming DMs private

**Arrange** Nora starts with an incoming DM.

**Act** She tries to add a public reply.

**Assert** A public reply is unavailable because there is no original comment.

## ACT-03 Wait before a second private reply

**Arrange** Nora configures a DM asking “Want the guide?” after a comment.

**Act** She tries to send the guide immediately in a second DM.

**Assert** The second DM requires a reply from the follower first.

## ACT-04 Continue on any reply

**Arrange** Nora asks “Want the guide?” by DM and sends the guide after any nonempty reply.

**Act** Mia comments “pricing”.

**Assert** Mia receives the question without the guide.

**Act** Mia replies “Yes, please”.

**Assert** Mia receives the guide once without supplying an email.

## ACT-05 Send consecutive DMs

**Arrange** Nora configures any incoming DM to send “Welcome!” followed by the guide.

**Act** Mia sends “Hello”.

**Assert** Mia receives “Welcome!” and then the guide without replying again.

## ACT-06 Group responses by trigger

**Arrange** Nora configures a “pricing” comment to receive “Sent!” publicly and “What's your email?” by DM. A valid email triggers two DMs, “Thank you!” followed by the guide.

**Act** Mia comments “pricing”.

**Assert** Mia sees the public reply and then the private question. She receives neither follow-up yet.

**Act** Mia replies “mia@example.org”.

**Assert** She receives “Thank you!” and then the guide.

**Act** Nora removes the public reply.

**Assert** The private question and both responses to the email remain.

## ACT-07 Require message text

**Act** Nora sets a public reply containing only spaces alongside a DM.

**Assert** Saving fails until she supplies reply text or removes the public reply.

**Act** She removes the public reply and saves.

**Assert** The comment triggers only the DM.

**Act** Nora saves a DM containing only spaces.

**Assert** Saving is blocked until she supplies a message.

## ACT-08 Limit public reply length

**Act** Nora tries to save a 501-character public reply.

**Assert** The reply is too long.

**Act** She shortens it to 500 characters and saves.

**Assert** The complete reply is saved.

## ACT-09 Limit DM length

**Act** Nora tries to save a 2,550-character DM.

**Assert** The DM is too long.

**Act** She shortens it to 2,549 characters and saves.

**Assert** The complete DM is saved.

## ACT-10 Require a keyword and email in the same reply

**Arrange** Nora asks “Reply with guide and your email” by DM. She sends the guide only when both conditions match.

**Act** Mia comments “pricing”.

**Assert** Mia receives the question privately.

**Act** Mia replies “guide”.

**Assert** The automation waits.

**Act** Mia replies “mia@example.org”.

**Assert** The automation still waits because this reply lacks “guide”.

**Act** Mia replies “Send the GUIDE to mia@example.org”.

**Assert** Mia receives one guide in the same conversation.

## ACT-11 Wait twice in one conversation

**Arrange** Nora asks for an email, then asks “Reply YES for the guide” and waits for “yes” before sending it.

**Act** Mia comments “pricing”.

**Assert** Mia receives only the private email request.

**Act** Mia replies “mia@example.org”.

**Assert** Mia receives the confirmation question and no link.

**Act** Mia replies “YES”.

**Assert** Mia receives the guide once.
