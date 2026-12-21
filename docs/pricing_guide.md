# Pricing guide delivery

As an Instagram user, I want to request pricing publicly and receive the guide without posting my email address in a comment.

**Arrange** For each scenario, an administrator defines and enables the same automation.

1. Start when a comment on any post contains **“pricing”**, ignoring case.
2. Reply to that comment with **“Sent you a DM!”**
3. Send the commenter a DM asking **“What's your email?”**
4. Wait up to seven days for a DM from that person containing a valid email address.
5. Send the pricing link <https://example.org/pricing> once in that conversation.

## E2E-01 Ignore “priced” when the keyword is “pricing”

**Act** A person comments **“priced”** on the post.

**Assert** The automation sends no public reply and no DM.

## E2E-02 Trigger on a keyword within a longer comment

**Act** Mia comments **“Can I get PRICING please?”**

**Assert** The automation replies **“Sent you a DM!”** once on Mia’s comment.

**Assert** Mia then receives one DM asking **“What's your email?”** The message contains no link.

## E2E-03 Receive the guide on the first try

**Act** Mia comments **“pricing”**.

**Assert** Mia receives the public reply first, then the private email request.

**Act** Mia replies **“mia@example.org”** in the same DM conversation.

**Assert** Mia receives <https://example.org/pricing> in exactly one follow-up DM. Her email and the link stay private.

## E2E-04 Correct an invalid email

**Act** Mia comments **“pricing”**.

**Assert** Mia receives the public reply, then the private email request.

**Act** Mia replies **“mia@”**.

**Assert** No link is sent. The conversation stays open.

**Act** Mia replies **“My email is mia@example.org”** a minute later.

**Assert** Mia receives <https://example.org/pricing> once in the same conversation. The automation does not repeat the public reply or email request.

## E2E-05 Never provide a valid email

**Act** Mia comments **“pricing”**.

**Assert** Mia receives the public reply, then the private email request.

**Act** Mia replies **“Just send me the link”**.

**Assert** Mia receives no link.

**Arrange** Seven days pass since the email request without a valid address.

**Assert** The conversation expires without sending the guide.

## E2E-06 Reply after the conversation expires

**Act** Mia comments **“pricing”**.

**Assert** Mia receives the public reply, then the private email request.

**Act** Mia leaves the DM unanswered for seven days.

**Assert** The conversation expires without sending the guide.

**Act** On day eight, Mia replies **“mia@example.org”** to the original DM.

**Assert** The conversation stays closed. Mia receives no link.
