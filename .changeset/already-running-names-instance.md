---
"@alleneubank/silo": patch
---

`silo up` and `silo env` with a different name, profile or config while the instance is still running, retained or awaiting cleanup now name the instance and its state instead of blaming a `--force` flag the user did not pass. With `--force`, the message is unchanged. The `ALREADY_RUNNING` code is unchanged.
