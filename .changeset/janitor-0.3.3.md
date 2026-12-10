---
"@alleneubank/silo": patch
---

Bundles Janitor 0.3.3, so `silo run --timeout` on Linux still ends a descendant that left the command's process group when one `/proc` entry answers without an inode. Janitor 0.3.2 lost its whole descendant snapshot in that case and drained only the original group.
