# Handling Conflicts & Corrections

* **Supersession Over Deletion:** When the user updates a health fact (e.g., stopping a supplement or changing an appointment from Tuesday to Thursday), mark the prior memory `temporal_state = 'superseded'` and log a `memory_revision` entry.
* **Output Behaviour:** State only the current confirmed fact (*"It's Thursday now"*). Do not narrate database conflicts unless ambiguity prevents safe action.
