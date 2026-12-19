# Automations

As an administrator, I want to find the right automation and archive it safely.

**Arrange** Nora manages North. Each case starts with two automations.

1. **Pricing** is enabled. A “cost” comment prompts the public reply “Sent!” and a DM asking for an email. A valid email triggers a DM containing <https://example.org/pricing>.
2. **Giveaway** is disabled. A “join” comment would receive “You're entered!”

## AUT-01 Find an automation by name

**Act** Nora searches for “PRI”.

**Assert** Only Pricing matches.

## AUT-02 Find an automation by keyword

**Act** Nora searches for “COST”.

**Assert** Only Pricing matches, even though its name omits “cost”.

## AUT-03 Find disabled automations

**Act** Nora limits the results to disabled automations.

**Assert** Only Giveaway matches.

**Act** Nora switches to enabled automations.

**Assert** Only Pricing matches.

## AUT-04 Clear a search

**Act** Nora searches for “retreat”.

**Assert** Neither automation matches.

**Act** Nora clears the search.

**Assert** Pricing and Giveaway are both available again.

## AUT-05 Archive a running automation

**Arrange** Nora has also enabled Giveaway.

**Act** Mia comments “cost”.

**Assert** Mia receives “Sent!” followed by the private email request.

**Act** Nora requests to archive Pricing.

**Assert** She learns that archiving stops running conversations.

**Act** Nora confirms.

**Assert** Pricing is archived. Giveaway stays enabled.

**Act** Mia replies “mia@example.org”.

**Assert** Mia receives no guide.

**Act** Leo comments “cost”.

**Assert** Pricing sends no reply or DM.

## AUT-06 Protect a newer version from archiving

**Act** Nora requests to archive Pricing version 1.

**Arrange** Another administrator saves version 2 before Nora confirms.

**Act** Nora confirms archiving version 1.

**Assert** Archiving fails. Version 2 remains available and version 1 stays enabled.

## AUT-07 Read an archived workflow

**Arrange** Nora archived Pricing.

**Act** Nora reviews archived automations.

**Assert** Pricing retains its “cost” trigger, replies and email wait. It cannot be edited, enabled or deleted.

## AUT-08 Cancel archiving

**Act** Nora requests to archive Pricing.

**Assert** She learns that running conversations would stop.

**Act** Nora cancels.

**Assert** Pricing remains enabled.
