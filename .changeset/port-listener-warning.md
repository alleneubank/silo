---
"@alleneubank/silo": patch
---

On macOS, `up` and `ci` warn when something other than the project's own containers already listens on one of its ports. OrbStack starts a container on a taken port without an error, so clients could reach another program unnoticed. The start continues and the exit status does not change; with `--json`, results and errors carry `portCheck`, which also names the ports that were not checked because a running container of the project may hold them. An interrupted `ci` also stops the command it was waiting for, such as a socket listing or a Docker query.
