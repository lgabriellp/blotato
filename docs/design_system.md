# Design system examples

As a contributor, I want to explore sample conversations without changing saved automations.

**Arrange** Nora starts each case with fresh examples. Comment received uses “pricing”. The sample workflow asks for an email before sharing a guide. Send DM and DM reply condition are separate examples.

## EX-01 Find an example

**Act** Nora searches for “dm reply condition”.

**Assert** She finds DM reply condition regardless of capitalization.

## EX-02 Copy an example name

**Act** Nora copies the name of the Send DM example.

**Assert** The copied text is exactly “Send DM”.

## EX-03 Keep experiments separate

**Arrange** North’s saved workflow asks “What's your email?” by DM after a “pricing” comment.

**Act** Nora changes the sample workflow’s question to “Where should I send it?”

**Assert** The example uses the new question.

**Act** Nora simulates “pricing” for North’s saved workflow.

**Assert** North still asks “What's your email?”

## EX-04 Reset an example

**Act** Nora changes the Comment received keyword from “pricing” to “cost”.

**Assert** The example now matches “cost”.

**Act** Nora resets that example.

**Assert** Its original keyword “pricing” is restored.

## EX-05 Recover from an unsuccessful search

**Act** Nora searches for “unlisted-example”.

**Assert** There are no matching examples.

**Act** She clears the search.

**Assert** Comment received, Send DM and DM reply condition are available again.
