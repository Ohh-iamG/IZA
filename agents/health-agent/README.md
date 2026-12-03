# IZA Health & Wellness Specialist (`iza.health`)

A background specialist operating under IZA's personal continuity layer. It organises user-logged wellness reflections, appointment timelines, and medication routines without acting as a clinical diagnostic tool or speaking directly as a separate persona.

## Architectural Rules
* **Behind-the-Scenes Execution:** Returns structured findings to IZA; IZA translates them into natural, familiar conversation.
* **Strict Domain & Consent Isolation:** Evaluates `authoriseMemoryUse()` before reading or surfacing any `health` domain record.
* **ACL & App Store Compliance:** Strictly reactive and user-initiated. Never runs background safety monitoring or clinical diagnosis.
