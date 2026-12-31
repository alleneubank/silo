---
'@alleneubank/silo': patch
---

`silo ci` shows Tilt's log on stderr while it runs, as `silo up` does. It no longer fails with `COMMAND_OUTPUT_LIMIT` when Tilt prints more than 1 MiB.
