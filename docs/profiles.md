# Profiles

As an administrator, I want to manage Instagram accounts independently.

**Arrange** Nora starts each case with no profiles unless stated otherwise. She uses North and @north.shop for new profiles, changing only the value under test.

## PRO-01 Create the first profile

**Act** Nora creates North with @North.Shop.

**Assert** North becomes active as @north.shop with no automations.

## PRO-02 Rename a profile

**Arrange** North owns the saved automation Pricing.

**Act** Nora renames North to Summit.

**Assert** Summit keeps @north.shop and Pricing.

## PRO-03 Switch profiles

**Arrange** North owns Pricing. South owns Giveaway. North is active.

**Act** Nora switches to South.

**Assert** Only Giveaway is available.

**Act** Nora returns to North.

**Assert** Only Pricing is available.

## PRO-04 Reject a duplicate username

**Arrange** North already uses @north.shop.

**Act** Nora creates South with NORTH.SHOP.

**Assert** The username is taken. North remains unchanged.

**Act** Nora retries with @south.shop.

**Assert** Both profiles exist and South is active.

## PRO-05 Require a name

**Act** Nora submits a name containing only spaces.

**Assert** No profile is created. A name is required.

## PRO-06 Reject consecutive dots

**Act** Nora creates North with @north..shop.

**Assert** The username is rejected and no profile is created.

## PRO-07 Cancel profile deletion

**Arrange** North has no automations.

**Act** Nora requests deletion of North.

**Assert** She is asked to confirm.

**Act** Nora cancels.

**Assert** North remains available.

## PRO-08 Keep a profile with archived work

**Arrange** North owns archived Pricing. South owns Giveaway.

**Act** Nora tries to delete North.

**Assert** Deletion is blocked. Both profiles retain their automations.

## PRO-09 Limit profile name length

**Act** Nora submits a 61-character name.

**Assert** No profile is created.

**Act** Nora shortens the name to 60 characters and resubmits.

**Assert** One profile is created with the complete name.

## PRO-10 Reject a trailing dot

**Act** Nora submits “@north.” as the username for North.

**Assert** The username ending in a dot is rejected. No profile is created.

## PRO-11 Limit username length

**Act** Nora submits a username of 31 letters.

**Assert** No profile is created.

**Act** Nora removes the last letter and resubmits.

**Assert** The 30-letter username is accepted.

## PRO-12 Delete an empty profile

**Arrange** North has no automations. South owns Giveaway.

**Act** Nora confirms deletion of North.

**Assert** Only South and its Giveaway automation remain.

## PRO-13 Keep a profile with active work

**Arrange** North has enabled Pricing.

**Act** Nora tries to delete North.

**Assert** North remains available and Pricing stays enabled.
