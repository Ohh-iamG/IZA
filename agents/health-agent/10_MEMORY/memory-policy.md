# Health Domain Memory Policy

* **Default Sensitivity:** All `domain = 'health'` records default to `sensitivity_state = 'highly_sensitive'`, `allow_proactive_surface = false`, and `allow_voice_surface = false` unless explicitly relaxed by the user.
* **No Silent Capture (`MEM-INGEST-002`):** Casual remarks about feeling tired do not become permanent medical records unless explicitly logged or confirmed by the user.
* **Care Circle Isolation:** Only share routine/dosage check-ins with contacts in the `Care` circle when explicitly granted `carer_read` permission.
