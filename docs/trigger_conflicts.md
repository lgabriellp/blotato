# Trigger conflicts

As an administrator, I want to know when multiple automations could answer the same message.

**Arrange** Nora enables Pricing on North. It replies “Prices sent” to comments containing “pricing”. For each case she defines Guide to reply “Guide sent” to the matching comment or DM.

## CON-01 Warn about overlapping keywords

**Act** Nora sets Guide to match comments containing “Pricing guide”.

**Assert** She learns that Pricing already matches and takes priority because it was enabled first.

**Act** She saves Guide.

**Assert** Guide is saved and disabled. Pricing stays enabled.

## CON-02 Check a sample against both rules

**Arrange** Guide matches comments containing “guide”.

**Act** Nora simulates “Send the pricing guide”.

**Assert** She learns that both rules match. Pricing would take priority.

**Act** She changes the sample to “Send the guide”.

**Assert** Only Guide matches and the warning clears.

## CON-03 Keep profiles separate

**Act** Nora creates Guide for “pricing” comments on South.

**Assert** North’s Pricing rule causes no warning.

## CON-04 Distinguish comments from DMs

**Act** Nora sets Guide to match DMs containing “pricing”.

**Assert** The comment rule causes no warning.

## CON-05 Check the version still in use

**Arrange** Nora saved an edit changing Pricing’s keyword to “cost”. The original version is still enabled.

**Act** She sets Guide to match “pricing” comments.

**Assert** The warning identifies the enabled “pricing” version.

## CON-06 Enable despite a warning

**Arrange** Nora approved Guide for comments containing “pricing guide”.

**Act** She asks to enable Guide.

**Assert** She learns that both rules match and only the earliest enabled rule can start.

**Act** She confirms activation.

**Assert** Both workflows are enabled.

**Act** Mia comments “pricing guide”.

**Assert** Only “Prices sent” appears. Guide stays idle even after Pricing finishes.

**Act** Nora disables Pricing. Mia comments “pricing guide” again.

**Assert** Only “Guide sent” appears on the new comment.

## CON-07 Ignore archived rules

**Arrange** Nora archives Pricing.

**Act** She sets Guide to match “pricing” comments.

**Assert** Archived Pricing causes no warning.

## CON-08 Warn about a rule accepting any DM

**Arrange** Nora also enables Welcome, which sends “Hello!” after any incoming DM.

**Act** She sets Guide to match DMs containing “guide”.

**Assert** She learns that Welcome already matches and takes priority.

## CON-09 Respect the winning rule’s limit

**Arrange** Pricing allows one conversation per person. Nora then enables Guide for “pricing guide”.

**Act** Mia comments “pricing guide”.

**Assert** Pricing replies “Prices sent” once.

**Act** After the reply, Mia posts a new “pricing guide” comment.

**Assert** The second comment is recorded. Neither automation replies.
