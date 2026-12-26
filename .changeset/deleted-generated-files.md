---
"@alleneubank/silo": patch
---

Generated files, or their folders, that were deleted on the project's own disk (for example by `git clean -fdx`) no longer lock the project: `silo env` writes them again, and `silo down --clean` retires the project without them.
