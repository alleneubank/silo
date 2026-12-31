---
'@alleneubank/silo': minor
---

New: `silo check -- <command>` starts the project's stack, runs the command with the project's variables, and removes the stack when it ends, also after a failure or Ctrl-C. Starting the same check twice in one folder is refused. After a crash, the next `silo check` there cleans up first.
