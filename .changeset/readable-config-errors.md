---
'@alleneubank/silo': patch
---

A mistake in `silo.toml` is answered with the file, the key and what is wrong, instead of a block of JSON. Its error code is now `INVALID_CONFIG` for every command, not `SILO_ERROR`.
