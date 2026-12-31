---
name: silo
description: Use when operating silo environments, editing silo.toml, switching profiles, or diagnosing Tilt/k3d allocation and cleanup.
---

# silo

Read the installed CLI's bundled reference with `silo doc <topic>` before
changing its configuration or repairing an environment. Discover topics with
`silo doc --list`; inspect commands with `silo help <command>`.

- `silo env [name]` atomically reserves ports, names and file targets, and
  exports env plus `.silo.lock`. It starts no stack. `silo up [name]` prepares
  the environment and supervises Tilt; repeating the same live `up` reuses it.
  `silo ci [name] --timeout 300s` runs the supervised CI flow.
- `silo check -- <cmd>` starts the stack, runs one command with the project's
  variables and removes the stack, also after a failure or an interrupt. Prefer it
  to `ci`, a test and `down` in a script. It first removes what an earlier run left in
  this folder, a stack of `ci` included, and refuses while `up` or another silo
  command works here.
- `silo run --slot <name> [--wait 30m] -- <cmd>` runs one command while
  holding a unit of each host slot (simulator, emulator, GUI session, port
  block). Projects declare `[slots.<name>]` with a default `cap` in `silo.toml`;
  `<account home>/.silo/host.toml` may override it. Exit 2 `SLOT_UNAVAILABLE` means no cap
  here; 75 `SLOT_WAIT_TIMEOUT` means the wait ran out. `silo status` names
  holders and waiters. See `silo doc commands`.
- `silo status --json` reports authoritative project/generation ownership,
  claims, state (`phase`) and cleanup problems. A live supervisor is not resource
  health: source the generated env and query
  `tilt get uiresources --port "$TILT_PORT"`. Keep lifecycle changes in silo.
- Stop with `silo down`: it stops the project's processes and removes its
  containers and networks. The k3d cluster, ports and names stay.
  `silo down --delete-cluster --clean` removes the cluster, the generated files
  and the record too. After a failure or a crash, run the same command again.
  Silo removes only what carries the project's labels, and never a named volume.
  It evaluates no Tiltfile and runs no teardown hooks.
- `silo release <id>` cleans up one project whose folder is gone, and
  `silo prune` all of them, containers and clusters included. A folder on a disk
  that is not connected looks deleted too, so ask before you run `prune`.
- When the Docker engine of a project no longer exists, `--clean
--without-docker` drops its files and record and removes nothing in Docker.
- Never delete the store, a lock or another project's reservation to make an
  allocation succeed. Never delete a conflicting object of somebody else. See
  `silo doc troubleshooting`.
- A changed name, profile or config applies when the project's `phase` is
  `reserved` or `stopped`. Run `down` first otherwise. `--force` chooses all ports
  again and drops the stored profile. Parallel stacks require separate roots and names.
  Clean before changing a recorded path (including capitalization) or removing
  a generated-file role, such as disabling k3d with a published kubeconfig.
  Profile selection is `--profile` > stored profile > base.
- `env`, `up`, `ci`, `check` and `down` ignore `COMPOSE_*`, `K3D_*`, `SILO_PROFILE` and
  `TILT_PORT` from the shell and name them in a warning. See `silo doc commands`.
- `LEGACY_STATE` is a host-wide, read-only refusal, including lock-only peers
  with no listener. Read its listing. Before a host's first new allocation,
  announce cutover, upgrade or retire every permitted old silo invocation,
  and wait for all old operations to finish. Have each owner stop and recreate
  its ephemeral environment. There is no migration or automatic old-client
  drain; do not run old clients after cutover. Never manufacture a clean scan
  by deleting another project's JSON entry or lock.
- Output and custom kubeconfig paths are literal ASCII project-relative files,
  without expansion, traversal or symlinked folders. Generated files are
  disposable: silo writes them again when missing or changed, and refuses a
  file it did not generate. Each needs a path of its own. The
  default kubeconfig alone may live under the invoking HOME's `.kube`.
- Prefer `${name}.localhost` host templates for browser cookie isolation.
  k3d registry needs `K3D_REGISTRY_PORT` in `[ports]`; map only declared allocated
  ports in `k3d.args`. Let silo select the k3d API port and own its control flags.

The canonical per-account SQLite store ignores `HOME` and
`SILO_PORT_REGISTRY_DIR` as allocation-store selectors. Changing those variables
cannot create an independent silo domain. See `silo doc ports`, `lockfile`,
`profiles`, `k3d`, `tilt`, and `troubleshooting` for details.
