---
"@alleneubank/silo": patch
---

`down --delete-cluster --clean` now reports a container that still uses the owned image cache in one message that names the container and says to resolve it with its owner, then rerun the command. The JSON message no longer ends in a newline, and `status` no longer suggests plain `down` while the cache deletion is refused.
