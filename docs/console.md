# Console

As a profile administrator, I want to try an automation safely before enabling it.

**Arrange** Nora starts each case independently. When she saves Pricing for North (@north.shop), the automation starts disabled with these steps.

1. Match a comment containing “pricing”.
2. Reply “Sent you a DM!” publicly and then ask “What's your email?” by DM.
3. Wait for the same follower to share a valid email by DM.
4. Send <https://example.org/pricing> privately.

## STU-01 Create a profile first

**Arrange** Nora has no profiles.

**Act** Nora starts the console.

**Assert** She must create a profile before creating an automation.

**Act** She creates North with @north.shop.

**Assert** North is active and ready for its first automation.

## STU-02 Return to saved work

**Arrange** Nora saves Pricing and leaves the console.

**Act** She returns to North.

**Assert** Pricing is still saved and disabled.

**Act** She resumes its simulation with “pricing”.

**Assert** The original public reply and private question appear in order.

## STU-03 Simulate without contacting followers

**Arrange** Nora saves Pricing.

**Act** She simulates Mia commenting “pricing”.

**Assert** Simulated Mia receives “Sent you a DM!” followed by the private question.

**Act** Nora replies as Mia with “mia@example.org”.

**Assert** The simulation delivers the guide once. Pricing stays disabled.

**Act** Mia comments “pricing” outside the simulation.

**Assert** Mia receives no public reply or DM.

## Feature stories

- [Pricing guide delivery](pricing_guide.md)
- [Profiles](profiles.md)
- [Automations](automations.md)
- [Workflow editing](workflow_editor.md)
- [Triggers](triggers.md)
- [Actions](actions.md)
- [Trigger conflicts](trigger_conflicts.md)
- [Conversation limits](conversation_limits.md)
- [Simulation](simulation.md)
- [Approval](approval.md)
- [Activation](activation.md)
- [Delivery and recovery](delivery.md)
- [Design system examples](design_system.md)
