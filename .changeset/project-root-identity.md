---
"@0xbigboss/silo": patch
---

Match projects by canonical root path, device and inode so a reused inode cannot select a different project's configuration. Successful `silo down --clean` retires the project ID. Run `silo prune --json` to remove unallocated, unlocked records for missing roots and report which projects were removed.
