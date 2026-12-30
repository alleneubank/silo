---
'@alleneubank/silo': patch
---

Pressing Ctrl+C just after `silo run`, `up`, `ci` or `down` has given its result no longer replaces the exit status with 130, or records the finished `up` or `down` as interrupted.
