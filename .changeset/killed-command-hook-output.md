---
"@alleneubank/silo": patch
---

`silo env`, `up` and `ci` take over from a silo command that was killed, instead of saying `BUSY` until `silo down` is run. After a killed start, `up` and `ci` still ask for `silo down` first. `silo status` asks for a cleanup only when `silo down` is needed. The output of `pre-up` and `post-up` hooks now appears on stderr while they run. An unreadable project folder is named in the error, and `silo release --help` says that a folder on a disconnected disk counts as gone.
