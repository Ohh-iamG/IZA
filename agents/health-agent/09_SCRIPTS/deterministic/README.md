# Deterministic Scripts

Place zero-LLM validation helpers here:
* `check_consent_gate.ts` — Verifies `allow_agent_access` and `allow_voice_surface` flags prior to prompt assembly.
* `expire_time_limited_notes.sql` — Transitions expired temporary health notes (`valid_until < now()`) out of active recall.
