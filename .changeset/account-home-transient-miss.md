---
"@alleneubank/silo": patch
---

A run waiting for a slot no longer fails with ACCOUNT_UNAVAILABLE when directory services briefly answer without the account. silo resolves the account home once per process instead of on every poll, and asks again twice (after 100 ms and 400 ms) when an answer is missing. An answer that stays missing, an ambiguous answer, or a failed query still refuses.
