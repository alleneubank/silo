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
- `silo run --slot <name> [--wait 30m] -- <cmd>` runs one command while
  holding a unit of each host slot (simulator, emulator, GUI session, port
  block). Projects declare `[slots.<name>]` with a default `cap` in `silo.toml`;
  `<account home>/.silo/host.toml` may override it. Exit 2 `SLOT_UNAVAILABLE` means no cap
  here; 75 `SLOT_WAIT_TIMEOUT` means the wait ran out. `silo status` names
  holders and waiters. See `silo doc commands`.
- `silo status --json` reports authoritative project/generation ownership,
  claims, resources and cleanup problems. A live supervisor is not resource
  health: source the generated env and query
  `tilt get uiresources --port "$TILT_PORT"`. Keep lifecycle changes in silo.
- Stop with `silo down`. k3d resources and all reservations remain owned.
  Receipted Compose containers are removed with their anonymous volumes.
  Cleanup stops only verified recorded process groups and removes recorded
  container/network IDs. It never evaluates Tiltfile or runs teardown hooks.
  Kubernetes workloads remain in a retained cluster. Finished owned Tilt/hook
  producers are recorded before deletion, including failed CI and stopped live
  up; recording is sealed before any deletion and cannot renew on retry. Missing
  non-delete facts or unsupported provenance require independent owner resolution.
  Matching names/labels without a pending owned producer never grant authority.
  `silo down --delete-cluster --clean` explicitly deletes the owned cluster,
  removing each exact receipted container ID with its anonymous volumes, then
  snapshots and claims once absence is proved. Only a directly created, durably
  receipted image cache may use name-addressed deletion, after independent
  executor receipt/token/identity/engine validation and an all-container reference
  check. `status --json` lists audit-only `anonymousVolumes`, even after a parent
  is gone. Named/explicit mounts and volumes still used elsewhere survive.
  Leaked or replaced names keep claims and block clean/force until their owner
  resolves them independently; Silo cannot clean a volume whose parent is gone.
  Inherited `volumes-from` provenance refuses before container removal.
  Ordinary down retains k3d's image cache; explicit cluster deletion removes its
  verified unused cache. Missing creation receipts and mismatches retain claims.
  Same-config ci/down/ci reuses its generation with new ID receipts and keeps
  old mount history. A terminal exact-ID delete can resolve through verified
  target absence; `resolved`/`target-absent` with null exit does not claim success.
  Unreleased store formats 1 and 2 require matching-old-proposal drain and owner-led
  recreation before format 3; format-2 clients also refuse format 3. No migration/reset is automatic.
  Failed or uncertain teardown retains ownership. Inspect `status` and
  `silo doc troubleshooting`; never delete the store, lock or peer reservation
  to make allocation succeed. Never adopt or delete a conflicting object.
- `--force` can reconfigure a stopped, reconciled generation. It refuses live,
  retained or uncertain state. Stop/reconcile before changing name, profile,
  ports or output paths. Parallel stacks require separate roots and names.
  Clean before changing a recorded path (including capitalization) or removing
  a generated-file role, such as disabling k3d with a published kubeconfig.
  Profile selection is `--profile` > `SILO_PROFILE` > stored profile > base.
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
