---
"@alleneubank/silo": patch
---

Recognize unmoved projects after a volume's device number (`st_dev`) changes across a macOS restart or remount, including rows written by silo 1.4.0–1.4.5. `status` verifies continuity read-only, and writable commands (`env`, `up`, `ci`, `down`) atomically refresh `projects`, `files`, `sinks`, and `file-target` claims (including swapped peer volumes) while keeping `<dev>/<ino>` and store formats 3/4 compatible with older 1.4.x clients.
