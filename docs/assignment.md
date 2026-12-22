# **Backend Engineering Take-Home Assignment @ Blotato**

**Objective**

We want to enable customers to create automations that are triggered when someone comments on one of their social media posts.

**Example use case**

Imagine a customer wants to automatically respond whenever someone comments **"pricing"** on any of their Instagram posts.

The automation should:

1. Reply to the comment with: **"Sent you a DM!"**
2. Send the user a direct message (DM) asking for their email address.
3. Wait for the user to respond.
4. Once a valid email address is received, send them another DM containing a link.

**Your Task**

Design the backend system that would support this automation.

You are free to decide how general-purpose or extensible your automation system should be. Please explain and justify your architectural and engineering decisions.

A few important points:

- This feature already exists in the product. We are not evaluating whether your solution matches the existing implementation.
- We are interested in your reasoning, technical approach, and engineering decisions.
- You can assume the system already supports receiving comments and messages, replying to comments, and sending direct messages through social media platforms.

**What to Cover**

Please describe:

- **System architecture:** The main components and how they interact.
- **Data model:** How you would structure and store automations, conversation states, user interactions, and related data.
- **Conversation model:** How automations are triggered, executed, paused while waiting for user input, and resumed.
- **Reliability and concurrency:** Any important considerations around retries, duplicate events, race conditions, idempotency, and concurrent conversations.

You don't need to over-engineer the solution. Focus on demonstrating sound engineering judgment and explaining the trade-offs behind your decisions.

**AI Usage Disclosure**

Please include a short write-up describing:

- Which parts of the solution you developed yourself.
- Where and how you used AI tools, if applicable.

**Submission**

Please share a link to your GitHub repository by replying to the email containing this assignment.

We look forward to seeing your approach!
