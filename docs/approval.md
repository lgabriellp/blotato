# Approval

As an administrator, I want to approve only the version I tested.

**Arrange** Nora saves Pricing version 1, initially disabled. A “pricing” comment prompts the DM “What's your email?” A reply containing a valid email releases <https://example.org/pricing>. Each completed simulation uses “pricing” and “mia@example.org” in that order.

## APR-01 Require a complete conversation

**Act** Nora simulates “pricing”.

**Assert** The person receives the private question.

**Act** She tries to approve before replying.

**Assert** Version 1 stays unapproved.

**Act** She replies “mia@example.org”.

**Assert** The guide arrives and she can now approve.

## APR-02 Approve without enabling

**Act** Nora completes the simulation.

**Assert** She receives the configured link privately.

**Act** She approves version 1.

**Assert** She returns to her automations. Version 1 is approved and disabled.

## APR-03 Protect an untested edit

**Act** Nora completes the simulation for version 1.

**Arrange** Another administrator saves version 2 with the question “Which email should we use?”

**Act** Nora tries to approve version 1.

**Assert** Approval fails. Version 2 retains the new question and still needs review.

## APR-04 Review each revision

**Arrange** Nora approved version 1.

**Act** She changes the question to “Which email should we use?” and saves.

**Assert** Version 2 is unapproved and disabled.

**Act** She simulates “pricing”.

**Assert** She receives the new question and must answer it before approving.

## APR-05 Approve a replacement separately

**Arrange** Version 1 is enabled. Nora saves version 2 with the question “Which email should we use?”

**Act** Nora completes the new simulation.

**Assert** She receives the revised question and then the guide after replying.

**Act** She approves version 2.

**Assert** Version 2 is approved. Version 1 stays enabled.

**Act** Mia comments “pricing”.

**Assert** Mia receives “What's your email?” from version 1.

## APR-06 Complete every wait

**Arrange** Nora adds a second question, “Reply YES for the guide”, after the email wait. The guide requires a reply containing “yes”.

**Act** She simulates “pricing”.

**Assert** The first DM asks for an email.

**Act** She replies “mia@example.org”.

**Assert** She receives the second question. Approval is still unavailable.

**Act** She replies “YES”.

**Assert** The guide arrives and she can approve the automation.

## APR-07 Preview an approved version

**Arrange** Nora approves Pricing. She tries the preview once while Pricing is disabled and again while it is enabled.

**Act** She selects **Preview**, comments “pricing” and sends “mia@example.org” in the sandbox.

**Assert** The conversation completes without another approval prompt. The preview appears under **Conversations** when **Include test conversations** is selected. Approval and activation stay unchanged, and no messages reach Instagram.
