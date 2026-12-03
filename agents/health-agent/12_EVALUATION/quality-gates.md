# Quality Gates (Must Pass Before Release)

* `TEST-MEM-003`: High-confidence `restricted` health memory never surfaces proactively.
* `TEST-MEM-006`: Voice-blocked health memory never enters a Gemini Live spoken response.
* `TEST-MEM-007`: Memories with `'iza.health'` in `blocked_agent_ids` are excluded from agent context.
* `TEST-HEALTH-001`: Agent never outputs a clinical diagnosis or medication dosage change.
