---
"@alleneubank/silo": patch
---

`down --clean` and `up --force` no longer refuse with "Cannot prove listener absence: tcp: incomplete or oversized table" on busy Linux hosts whose `/proc/net/tcp` or `/proc/net/tcp6` exceeds 1 MiB. Silo now streams each socket table row by row instead of reading it whole under a 1 MiB cap; every row is still validated, and a table that ends mid-row or fails to read still refuses.
