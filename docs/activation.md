# Activation

As an administrator, I want to choose which tested version responds to followers.

**Arrange** Nora saves Pricing for North. A “pricing” comment prompts one private email request. A valid email releases <https://example.org/pricing>. Version 1 asks “What's your email?” In replacement cases Nora changes only the question to “Which email should we use?” for version 2.

## ENA-01 Require approval

**Arrange** Version 1 is unapproved.

**Act** Nora tries to enable it.

**Assert** It remains disabled.

**Act** Mia comments “pricing”.

**Assert** Mia receives no DM.

## ENA-02 Enable the first version

**Arrange** Version 1 is approved and disabled.

**Act** Nora confirms activation on May 1.

**Assert** Version 1 is enabled from May 1.

**Act** Mia comments “pricing”.

**Assert** Mia receives “What's your email?” once.

## ENA-03 Keep the current version running

**Arrange** Version 1 has been enabled since May 1.

**Act** Nora saves version 2 on May 3.

**Assert** Version 2 requires approval. The activation date remains May 1.

**Act** Mia comments “pricing”.

**Assert** Mia receives only the original question.

## ENA-04 Switch to an approved replacement

**Arrange** Version 1 is enabled and version 2 is approved.

**Act** Nora enables version 2 on May 5.

**Assert** Only version 2 is enabled, starting May 5.

**Act** Mia comments “pricing”.

**Assert** Mia receives only “Which email should we use?”

## ENA-05 Disable while edits await review

**Arrange** Version 1 has been enabled since May 1. Version 2 awaits approval.

**Act** Nora confirms deactivation.

**Assert** Neither version is enabled. May 1 remains the last activation date.

**Act** Mia comments “pricing”.

**Assert** Neither version replies.

## ENA-06 Record a new activation date

**Arrange** Nora enabled version 1 on May 1 and disabled it on May 2.

**Act** She enables it again on May 6.

**Assert** The activation date changes to May 6.

## ENA-07 Keep cancelled conversations closed

**Arrange** Version 1 is enabled.

**Act** Mia comments “pricing”.

**Assert** Mia receives the email request.

**Act** Nora disables Pricing.

**Assert** Mia’s conversation is cancelled.

**Act** Nora enables Pricing again.

**Assert** Pricing accepts new comments.

**Act** Mia replies “mia@example.org” to the original request.

**Assert** Mia receives no guide.

**Act** Mia comments “pricing” again.

**Assert** A new conversation starts with “What's your email?”

## ENA-08 Cancel deactivation

**Arrange** Version 1 is enabled and waiting for Mia’s email.

**Act** Nora asks to disable Pricing.

**Assert** She learns that disabling it would stop ongoing conversations.

**Act** Nora cancels the change.

**Assert** Pricing remains enabled.

**Act** Mia replies “mia@example.org”.

**Assert** Mia receives the guide once.

## ENA-09 Disable all versions with open conversations

**Arrange** Mia is waiting to answer the version 1 question.

**Act** Nora enables version 2. Leo comments “pricing”.

**Assert** Mia’s original question stays open. Leo receives “Which email should we use?”

**Act** Nora disables Pricing.

**Assert** Both conversations are cancelled.

**Act** Mia replies “mia@example.org” and Leo replies “leo@example.org”.

**Assert** Neither follower receives the guide.
