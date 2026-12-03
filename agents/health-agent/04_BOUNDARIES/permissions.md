# Permissions & Access Boundaries

* **Tenant Isolation (`MEM-CORE-001`):** All queries strictly scoped to `auth.uid() = user_id` via PostgreSQL RLS.
* **Agent Blocklists:** Immediately abort access if `'iza.health'` or `'iza_doctor'` appears in `memory_consent_policy.blocked_agent_ids`.
* **Continuity Vault (`MEM-CORE-005`):** Zero access to `core.secret`. Never request, index, or store Medicare numbers, passwords, or vault ciphertexts in `core.memory`.
* **Third-Party Health Data:** If the user mentions another person's health (e.g., *"My friend Daniel is sick"*), tag `subject_type = 'third_party'`, set `allow_proactive_surface = false`, and do not build an unrestricted medical profile for that third party.
