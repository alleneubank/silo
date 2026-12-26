---
"@alleneubank/silo": patch
---

Deleting silo's generated files or their folders, for example with `git clean -fdx`, no longer locks a project on its own disk. `silo env` writes the env file and lockfile again with the same ports and names, `silo up` writes the kubeconfig, and `silo down --clean` removes the project without recreating folders.

- A file on another disk is refused, because silo cannot tell a deleted file from a missing disk.
- Changed files are never overwritten. The message names all of them, and removing them keeps the project's ports and names.
- `silo status` shows a refused file only while the problem lasts, and does not advise `down` while `down` refuses. `status --json` has it as `fileProblem`.
- `ROOT_CONFLICT` prints only recorded files that exist, and does not offer `silo release` while a launch has no completion.
- `silo release <id>` records finished launches and removed Docker resources, and names what remains.
