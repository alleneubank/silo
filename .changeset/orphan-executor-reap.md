---
"@alleneubank/silo": patch
---

`silo run`: when Janitor is lost after the command's executor exited, the run now waits (up to 5 seconds) for the orphaned executor to be reaped before naming the reason, so a group with no remaining member reports `supervisor-lost` instead of sometimes `leader-exited`.
