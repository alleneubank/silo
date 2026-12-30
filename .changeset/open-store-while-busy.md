---
"@alleneubank/silo": patch
---

Commands no longer fail now and then with `LEASE_STORE_UNAVAILABLE` when several start at once on a computer that has no store yet, or while another command finishes writing or was killed while writing.
