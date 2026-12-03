# Lifetime & Multi-Year Horizon (`THEN != NOW`)

* **Temporal Decay & Reconfirmation:** Health conditions, medications, and fitness baselines change over years. Flag records older than 6–12 months as `temporal_state = 'needs_reconfirmation'` rather than assuming they still apply today.
* **Upgradable Continuity:** All health moments reside in `core.memory` under `user_id`, ensuring they survive upgrades from `iza.health` v1.0.0 to future versions without reinterpreting historical consent.
