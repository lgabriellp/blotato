# Conversation limits

As a profile administrator, I want to control how often a person can start a conversation with an automation while keeping their current conversation intact.

**Arrange** Nora defines Pricing on North. A “pricing” comment gets “Sent you a DM!” and a private “What's your email?” A DM containing a valid email releases <https://example.org/pricing> and ends the conversation. Nora simulates, approves and enables each version before people use it.

## LIM-01 Allow unlimited conversations by default

**Act** Nora leaves **Max conversations per person** blank. Mia comments “pricing” and replies to the question with “mia@example.org”.

**Assert** Mia receives the guide once. Her email only satisfies the condition and is never saved as a contact detail.

**Act** Mia posts a new “pricing” comment.

**Assert** She receives a fresh public reply and private question.

## LIM-02 Keep the first conversation

**Act** Mia comments “pricing” twice before the first reply arrives.

**Assert** Both comments are recorded. Only the first conversations a conversation.

**Act** While waiting for the guide, Mia comments “pricing” again and sends “How much?”

**Assert** Both interactions are recorded. Mia receives no further response and the original question remains open.

**Act** Mia sends “mia@example.org”.

**Assert** She receives the guide once. The other comments never start conversations.

## LIM-03 Count the first conversation

**Arrange** Nora limits Pricing to one conversation per person.

**Act** Mia completes Pricing, then Mia and Leo each comment “pricing”.

**Assert** Mia’s comment is recorded without a reply. Leo receives his first public reply and private question.

## LIM-04 Count conversations across versions

**Arrange** Nora allows two conversations. Mia’s first conversation ends in a delivery failure after retries.

**Act** Mia comments “pricing” again. Nora disables Pricing while it waits for Mia’s email.

**Assert** The second conversation counts even though Nora cancelled it.

**Act** Nora changes the question and enables the new version with the same limit. Mia comments “pricing”.

**Assert** Mia receives no reply because she already started twice.

**Act** Nora selects **Set to unlimited** in the editor and saves. The preview shows **Unlimited conversations per person**. Nora approves and enables the new version. Mia posts another “pricing” comment.

**Assert** Mia gets the new question once. Earlier comments remain closed.

## LIM-05 Validate an explicit limit

**Act** Nora tries to save zero, a negative number and a fraction separately.

**Assert** Each attempt fails. She can leave the limit unset or enter a positive whole number.
