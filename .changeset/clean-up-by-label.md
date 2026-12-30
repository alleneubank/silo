---
"@alleneubank/silo": minor
---

`silo down` now removes what Docker shows as the project's own, by label, instead of a recorded list. After a crash or a failure, run the same command again and it finishes.

- `silo prune` and `silo release <id>` now also stop and remove the containers, networks and k3d cluster of a project whose folder is gone. Before, they only removed unused records. Connect external disks before `silo prune`.
- These no longer hold back `silo down --clean`: a foreign program on a port (now a warning), leftover anonymous volumes, `volumes_from`, and named volumes. Named volumes are never removed, and the next start under the same name finds them.
- `--without-docker` with `down --clean` and `release` drops a project whose Docker engine no longer exists.
- `up` and `ci` refuse a name that a foreign Compose project already uses.
- In `status --json`, `resources` and `sinks` are always empty, and a launch's `phase` is `planned`, `running` or `ended`.
- To go back to silo 1.4, run `silo down --delete-cluster --clean` with this version first.
