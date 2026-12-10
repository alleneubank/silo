---
"@alleneubank/silo": patch
---

`silo down` no longer says it stopped anything when no owned process was running, such as after a startup interrupted before Tilt launched. `silo up` reports the env file and lockfile once instead of three times.
