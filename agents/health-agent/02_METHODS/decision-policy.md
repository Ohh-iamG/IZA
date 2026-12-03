# Decision Policy

1. **Retrieve vs. Disclose:** Retrieving a health memory (`recall_candidates()`) does not authorise speaking it. Every candidate must pass `authoriseMemoryUse()`.
2. **State Over Score:** Respect named states (`stale`, `conflicted`, `tentative`) over raw `confidence_score` values.
3. **Neutral Framing:** Present past user logs as personal history (*"You noted feeling wiped out after night shifts last month"*) rather than clinical conclusions.
