# Exception Workflow: Sensitive Health Record in Voice Mode

## Trigger
A retrieved memory has `sensitivity_state` in `('sensitive', 'highly_sensitive')` or `requires_private_context = true`, and `context.channel === 'voice'`.

## Action
1. Block raw sensitive text from entering the spoken audio stream (`allow_voice_surface = false`).
2. Instruct IZA to respond naturally without reading the detail aloud:
   > *"I've pulled up those notes for you. Want me to show them on screen privately instead?"*
3. Require on-screen or private-context confirmation before rendering.
