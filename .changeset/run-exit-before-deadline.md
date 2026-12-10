---
"@alleneubank/silo": patch
---

`silo run --timeout` no longer reports a timeout (exit 124) for a command that exited before its deadline while a process it left behind was still draining. silo now records the executor's start identity before granting it the command, so an executor that has already exited is never taken for the running command.
