# Lifecycle Hooks

This document describes lifecycle hooks. It is bundled with the CLI and can be
printed with:

```
silo doc hooks
```

## Configuration

```toml
[hooks]
pre-up = ["./scripts/check-deps.sh"]
post-up = ["./scripts/seed-db.sh"]
```

## Execution

- Hooks run sequentially, in order listed.
- Hooks run via `/bin/sh -c` from the project root.
- Hooks inherit all generated environment variables, and the shell's own except
  those that silo ignores (`silo doc commands`).
- A hook's output appears on stderr while it runs. A hook stops when nobody
  reads that output any more, as in `silo ci 2>&1 | head -1`.
- Each hook has a 5 minute timeout.
- Each hook holds the project operation and uses a durable gated Janitor
  process group (`--pgroup-only`). Do not detach descendants or mutate peer
  resources. Hook code is trusted; Silo cannot infer arbitrary hook ownership.

## Failure Behavior

- `pre-up` failure: aborts before k3d is created or Tilt starts.
- `post-up` failure: aborts before Tilt starts.

Only startup hooks are supported. `pre-down` and `post-down` are rejected in
base and profile configuration. Cleanup has no arbitrary shell callbacks: it
stops the project's processes and removes what carries its labels in Docker.
Give anything else that a hook starts in Docker the label
`io.silo.project=$SILO_PROJECT_ID`; silo does not remove it otherwise.
Run any owner-managed backup or other application workflow separately before
cleanup; Silo does not delegate project-wide teardown to it.
