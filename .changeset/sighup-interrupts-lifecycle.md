---
"@alleneubank/silo": patch
---

`up`, `ci` and `down` treat SIGHUP, which closing the terminal sends, like SIGINT and SIGTERM: they report `interrupted by SIGHUP`, record cleanup-required, and exit 129. `silo run` keeps SIGHUP's default behavior.
