# @0xbigboss/silo

## 2.1.0

### Minor Changes

- ae13544: New: `silo check -- <command>` starts the project's stack, runs the command with the project's variables, and removes the stack when it ends, also after a failure or Ctrl-C. Starting the same check twice in one folder is refused. After a crash, the next `silo check` there cleans up first.

### Patch Changes

- ae13544: `silo ci` shows Tilt's log on stderr while it runs, as `silo up` does. It no longer fails with `COMMAND_OUTPUT_LIMIT` when Tilt prints more than 1 MiB.

## 2.0.3

### Patch Changes

- 6ce0e63: silo runs on Bun 1.4.5 or later. Before, the package asked for exactly 1.4.5.
- abcc519: Pressing Ctrl+C just after `silo run`, `up`, `ci` or `down` has given its result no longer replaces the exit status with 130, or records the finished `up` or `down` as interrupted.
- 6ce0e63: A mistake in `silo.toml` is answered with the file, the key and what is wrong, instead of a block of JSON. Its error code is now `INVALID_CONFIG` for every command, not `SILO_ERROR`.

## 2.0.2

### Patch Changes

- 5b0fce9: `silo env`, `up` and `ci` take over from a silo command that was killed, instead of saying `BUSY` until `silo down` is run. After a killed start, `up` and `ci` still ask for `silo down` first. `silo status` asks for a cleanup only when `silo down` is needed. The output of `pre-up` and `post-up` hooks now appears on stderr while they run. An unreadable project folder is named in the error, and `silo release --help` says that a folder on a disconnected disk counts as gone.

## 2.0.1

### Patch Changes

- dfcdf9c: Commands no longer fail now and then with `LEASE_STORE_UNAVAILABLE` when several start at once on a computer that has no store yet, or while another command finishes writing or was killed while writing.

## 2.0.0

### Major Changes

- 6ba9191: The same folder and the same `silo.toml` now give the same setup, whatever shell starts it.

  - **Breaking:** `env`, `up`, `ci` and `down` ignore `SILO_PROFILE`, `TILT_PORT`, `COMPOSE_*` and `K3D_*` from the shell, and a warning names them. Choose a profile with `--profile`, name `TILT_PORT` in `[ports]`, and set Compose and k3d variables in the Tiltfile. Other variables pass through, and `silo run` passes all of them.
  - **Breaking:** a changed name, profile or `silo.toml` applies without `--force` once the project is stopped, and ports whose setting did not change keep their numbers. An edit of comments or order changes nothing. The codes `CONFIG_CHANGED` and `PROFILE_SWITCH` are gone. `--force` chooses all ports again and drops the stored profile.
  - A folder without a given name gets the same name each time. After `down --clean` and a new start it finds the data in its named volumes, unless another project took the name meanwhile. An existing project keeps its name until `down --clean`.
  - A `.env` file in the project's folder reaches Tilt only when silo starts in that folder.

### Minor Changes

- d18dfc5: `silo down` now removes what Docker shows as the project's own, by label, instead of a recorded list. After a crash or a failure, run the same command again and it finishes.

  - `silo prune` and `silo release <id>` now also stop and remove the containers, networks and k3d cluster of a project whose folder is gone. Before, they only removed unused records. Connect external disks before `silo prune`.
  - These no longer hold back `silo down --clean`: a foreign program on a port (now a warning), leftover anonymous volumes, `volumes_from`, and named volumes. Named volumes are never removed, and the next start under the same name finds them.
  - `--without-docker` with `down --clean` and `release` drops a project whose Docker engine no longer exists.
  - `up` and `ci` refuse a name that a foreign Compose project already uses.
  - In `status --json`, `resources` and `sinks` are always empty, and a launch's `phase` is `planned`, `running` or `ended`.
  - To go back to silo 1.4, run `silo down --delete-cluster --clean` with this version first.

- d18dfc5: A project is now its folder's path, and its generated files are disposable. A deleted or edited `.localnet.env`, `.silo.lock` or kubeconfig is written again with the same ports and name, a changed disk number no longer matters, and a copied folder gets ports of its own. An interrupted CI export no longer blocks cleanup. The first command that changes a project of silo 1.4 converts it, and 1.4 then refuses that project: run `silo down --delete-cluster --clean` before going back.

### Patch Changes

- d18dfc5: On macOS, `env --force` and `down --clean` no longer fail now and then with `SOCKET_OBSERVATION_FAILED: malformed file record` while another program holds a socket through a fileport.

## 1.4.6

### Patch Changes

- a5996e8: Bundles Janitor 0.3.4. On macOS, stopping a command cleanly, for example with `silo run --timeout`, no longer prints warnings about processes that were not left behind.
- 99340ac: When another project has claimed the env file, the `PATH_CONFLICT` refusal now says what works: set `output` to a file in another folder. It no longer suggests another name, which did not help.
- af55d46: On macOS, `up` and `ci` warn when something other than the project's own containers already listens on one of its ports. OrbStack starts a container on a taken port without an error, so clients could reach another program unnoticed. The start continues and the exit status does not change; with `--json`, results and errors carry `portCheck`, which also names the ports that were not checked because a running container of the project may hold them. An interrupted `ci` also stops the command it was waiting for, such as a socket listing or a Docker query.
- 9041cad: Recognize unmoved projects after a volume's device number (`st_dev`) changes across a macOS restart or remount, including rows written by silo 1.4.0–1.4.5. `status` verifies continuity read-only, and writable commands (`env`, `up`, `ci`, `down`) atomically refresh `projects`, `files`, `sinks`, and `file-target` claims (including swapped peer volumes) while keeping `<dev>/<ino>` and store formats 3/4 compatible with older 1.4.x clients.

## 1.4.5

### Patch Changes

- 7618209: Qualifies and pins Bun 1.4.5 as the supported runtime (SQLite 3.54.1 in the Linux artifact), updating `engines.bun`, CI/release workflows, and documentation.

## 1.4.4

### Patch Changes

- b4efe55: Bundles Janitor 0.3.3, so `silo run --timeout` on Linux still ends a descendant that left the command's process group when one `/proc` entry answers without an inode. Janitor 0.3.2 lost its whole descendant snapshot in that case and drained only the original group.
- 1523a28: `silo run`: when Janitor is lost after the command's executor exited, the run now waits (up to 5 seconds) for the orphaned executor to be reaped before naming the reason, so a group with no remaining member reports `supervisor-lost` instead of sometimes `leader-exited`.

## 1.4.3

### Patch Changes

- 0eac6de: A run waiting for a slot no longer fails with ACCOUNT_UNAVAILABLE when directory services briefly answer without the account. silo resolves the account home once per process instead of on every poll, and asks again twice (after 100 ms and 400 ms) when an answer is missing. An answer that stays missing, an ambiguous answer, or a failed query still refuses.
- d23f7c7: `silo up` and `silo env` with a different name, profile or config while the instance is still running, retained or awaiting cleanup now name the instance and its state instead of blaming a `--force` flag the user did not pass. With `--force`, the message is unchanged. The `ALREADY_RUNNING` code is unchanged.
- 742eb5e: `down --delete-cluster --clean` now reports a container that still uses the owned image cache in one message that names the container and says to resolve it with its owner, then rerun the command. The JSON message no longer ends in a newline, and `status` no longer suggests plain `down` while the cache deletion is refused.
- f674281: `silo down` no longer says it stopped anything when no owned process was running, such as after a startup interrupted before Tilt launched. `silo up` reports the env file and lockfile once instead of three times.
- 5147677: `silo run --timeout` no longer reports a timeout (exit 124) for a command that exited before its deadline while a process it left behind was still draining. silo now records the executor's start identity before granting it the command, so an executor that has already exited is never taken for the running command.
- 98b7dbc: `up`, `ci` and `down` treat SIGHUP, which closing the terminal sends, like SIGINT and SIGTERM: they report `interrupted by SIGHUP`, record cleanup-required, and exit 129. `silo run` keeps SIGHUP's default behavior.
- 9a8a63f: Text `silo status` marks deleted resource receipts with `; deleted`, so an old receipt and its same-name replacement are distinguishable without `--json`. JSON output is unchanged.
- a803620: `down --clean` and `up --force` no longer refuse with "Cannot prove listener absence: tcp: incomplete or oversized table" on busy Linux hosts whose `/proc/net/tcp` or `/proc/net/tcp6` exceeds 1 MiB. Silo now streams each socket table row by row instead of reading it whole under a 1 MiB cap; every row is still validated, and a table that ends mid-row or fails to read still refuses.

## 1.4.2

### Patch Changes

- 96f2201: Bundles Janitor 0.3.2, so `silo run` no longer fails with RUN_STOP_INCOMPLETE after a successful task on busy Macs.
- 1816063: Release a stranded project lease with `silo release <id>` after its root is deleted and its processes and resources are gone. Find the project ID with `silo status --list`.

## 1.4.1

### Patch Changes

- 4121a0c: Match projects by canonical root path, device and inode so a reused inode cannot select a different project's configuration. Successful `silo down --clean` retires the project ID. Run `silo prune --json` to remove unallocated, unlocked records for missing roots and report which projects were removed.

  Install this release from the new npm package, `@alleneubank/silo`. The executable is still `silo`.

## 1.4.0

### Minor Changes

- 4cecc9f: silo now ships its own Janitor 0.3.1 (macOS arm64/x86_64, Linux aarch64/x86_64) and no longer needs `janitor` on PATH; a Janitor on PATH is ignored. On first use silo copies the binary to `~/.silo/janitor/<version>-<digest>/janitor`. `SILO_JANITOR=<path>` runs another Janitor binary instead. Projects can drop their Janitor pin once they require this release.

## 1.3.0

### Minor Changes

- bbca2f2: Projects can now set a default cap per slot, so a new host runs `silo run`
  with no setup. Add `cap = <n>`, or `cap = { macos = <n>, linux = <n> }`, under
  `[slots.<name>]` in silo.toml. `<account home>/.silo/host.toml` becomes
  optional: an entry there overrides every project default on that host, up or
  down, and the new value `0` turns a slot off. Without a host entry, the
  smallest default among the projects queued for the slot applies. A slot with
  no cap from either source still refuses with `SLOT_UNAVAILABLE`, which now
  names both places to set one. `silo status` shows each slot's cap source
  (`--json`: `capSource`, `hostFile`, `projectCaps`).

  `cap` is new in silo.toml and silo 1.2.0 rejects it: a project that adds it
  must require this release. Existing host files keep working unchanged, but
  silo 1.2.0 rejects a host file containing a `0` entry, for every slot: upgrade
  every silo on the host before writing one. In `status --json`, a slot's `cap`
  is `0` when the host turns it off.

  `LEGACY_STATE` now says, for each silo 0.x registry entry, whether that
  project's own 0.x `down` can remove it. An entry whose root moved or became a
  symlink, or no longer exists, cannot be removed by any 0.x `down`; the listing
  says so and names the recorded ports and PIDs to check before deleting it by
  hand. silo still deletes nothing.

## 1.2.0

### Minor Changes

- 1447eef: Add `silo run --timeout <dur>` and runs without slots. `--timeout` bounds a
  run from its grant (on-acquire and the command, not the slot wait): at the
  deadline Janitor sends SIGTERM to the command's whole process group and the
  `setsid` descendants it proves, SIGKILL after the grace; silo releases its
  slots and exits 124, and `--json` reports `run.timedOut`. A command that exits
  before the deadline keeps its own status. `--kill-after <dur>` sets the
  SIGTERM-to-SIGKILL grace for every stop (default 5s). `--timeout` takes 1s to
  7 days, `--kill-after` 1s to 10m. `silo run` stays in its caller's process
  group, so Ctrl-C or a group signal still stops the command (exit 130/143),
  unlike wrapping it in `timeout -k`. `--slot` is now optional: a run without
  slots reads no silo.toml, opens no store and needs no Docker, so task runners
  can give every task a deadline that ends its whole process tree.

  A run now reports a stop, a timeout, an interrupt or a release only once
  Janitor has exited on its own and the group has no member. If Janitor is
  killed or stalls, silo stops the group itself and fails with
  `RUN_STOP_INCOMPLETE` (exit 1, with `cause` and `reason`), keeping any slots
  held; this replaces the `released: false` result of 1.1.0.

## 1.1.0

### Minor Changes

- 7405738: Add host slots and `silo run --slot <name> [--wait <dur>] [--json] -- <cmd>`:
  run a command while holding one unit of each named host slot. Projects declare
  `[slots.<name>]` (env, on-acquire, ports) in silo.toml; host operators cap
  slots in `<account home>/.silo/host.toml`. Grants are first in, first out and
  all-or-none across slots; units are released when the run's process group
  ends, or by a later run once the holder is proved gone. `silo status` lists
  holders and waiters.

  New port allocations, including the env/up fallback and declared defaults,
  stay outside the kernel's live ephemeral range. Existing generations keep
  their ports.

  Upgrade note: the first `silo run` on a host upgrades the account store from
  format 3 to format 4 in place, with no downgrade. silo 1.0.0 then refuses the
  store with `LEASE_STORE_UNAVAILABLE: cannot open …; allocation refused`, even
  for `status` and `down`; that message means a newer silo upgraded the store.
  Upgrade every silo on the host before the first `silo run`. Project-only use
  leaves the store at format 3.

## 1.0.0

### Major Changes

- 832d08d: Allocate project ports, final resource names and physical file targets atomically
  in a canonical per-account SQLite store. Fence lifecycle effects and cleanup by
  project/generation ownership, journal gated process groups and exact backend
  receipts, and retain reservations after uncertain failures. Existing unowned
  resources/files refuse instead of being reused or deleted.

  BREAKING: before a host's first new allocation, announce the cutover, upgrade or
  retire every permitted old silo invocation, and wait until all old operations
  are terminal—including commands paused before publishing state. Stop projects
  with their own old silo, then recreate the ephemeral environments. Any legacy
  JSON reservation or root lock returns read-only LEGACY_STATE; malformed and
  lock-only entries also block. Nothing migrates and no data, ports, clusters or
  volumes carry over. Do not run old clients after cutover. An old client's later
  writes may collide; visible legacy state blocks new commands but does not undo
  that old invocation. Project owners resolve their own leftovers.

  BREAKING: output/custom kubeconfig paths are literal ASCII project-relative
  files; aliases, traversal, symlinks, hardlinks and existing unreceipted files
  refuse. Lockfile version 2 is a snapshot, not allocation authority. Changing HOME
  or SILO_PORT_REGISTRY_DIR cannot select an independent store. --force no longer
  disowns a live stack: reconcile first, or use separate roots and names. Clean
  requires proof of terminal commands, absent resources and free declared ports.
  Container receipts retain anonymous mount names for audit after parent deletion.
  Down removes exact receipted Compose container IDs with their anonymous volumes;
  explicit cluster deletion does the same for k3d. Only a directly created, durably receipted k3d image cache can use Docker's
  name-addressed removal, after independent executor receipt/identity/token/engine
  validation and an all-container reference check. Other volumes gain no authority. Named/explicit mounts and volumes still referenced elsewhere survive;
  inherited volumes-from provenance refuses. Leaked or replaced names block clean
  and force with retained claims until their owner resolves them independently.
  Explicit cluster deletion removes its verified unused image cache. Docker has no
  conditional volume deletion; external replacement after final inspection is a
  disclosed residual race. A durable successful exact
  deletion retry is reconciled on recovery even if the caller crashed first.

  BREAKING: down stops verified recorded processes and deletes recorded immutable
  container/network IDs and receipt-bound image caches; it never runs tilt down, compose down or arbitrary
  teardown hooks. Pre-down/post-down config keys are rejected, including profiles.
  Kubernetes workloads remain with a retained cluster. Finished owned producers,
  including k3d network/volume/cluster creates, hooks, failed CI and live up stopped
  by down, are recorded before deletion. Known failed creates reconcile after their
  outputs or absence are recorded. Recording is sealed once per producer; a cleanup retry cannot
  adopt a replacement from that old launch. Unknown producers/missing non-delete
  facts still require independent owner resolution.

  Resource history is keyed by immutable container/network IDs so ordinary
  stop/restart can record fresh same-name IDs in the same generation. Terminal
  exact-ID delete requests reconcile when that target is verified absent, including
  an explicit target-absent resolution with unknown exit if completion was lost.
  No success is invented and unknown creates remain unresolved. Unreleased proposal
  store formats 1 and 2 are refused without schema migration by format 3; format-2
  clients also refuse format 3. SQLite's native
  rollback recovery remains available to writable lifecycle commands. Owners drain the matching old
  proposal before recreating. There is no automatic store migration or reset.
  Terminal reconciled launch/completion history is compacted at the 1024-record
  limit, preserving unresolved facts and resource/mount history for cleanup.
  JSON resource receipts expose `deleted` to distinguish recorded tombstones.

  Pin Bun 1.4.4 and Janitor 0.3.1. Release remains gated on matching specialist
  review and native Linux/macOS rehearsal; this changeset does not authorize
  publication or the stop/recreate of any existing host project.

## 0.9.0

### Minor Changes

- c5c00b4: Honor explicit Tilt hosts, support project-relative `k3d.kubeconfigPath`, and
  add `tilt.webMode = "prod"` for embedded production web assets.

  Preserve peer port reservations during reads, including stale entries. Refuse
  allocation when peer records or liveness cannot be read reliably, and publish
  the current project's reservation atomically. Owners retire their own entries
  with `silo down --clean`; allocators still require external serialization.

## 0.8.1

### Patch Changes

- efc5c86: CLI commands print the next correct command at stop points: Tilt API port on
  `silo status` / already-running `up`, "did not start Tilt" on `silo env`,
  kept k3d cluster on `silo down`, install URLs for missing tools, and available
  topics for unknown `silo doc` names.

## 0.8.0

### Minor Changes

- ca78806: `silo ci` now sets `CI=true` in the environment it hands Tilt, and no longer
  requires `GITHUB_ENV`.

  Tiltfiles commonly gate e2e resources on `os.environ.get("CI") == "true"`.
  GitHub Actions sets `CI` for free, so workflows never state it and the gap is
  invisible until you run locally: the gated resources stay manual, never
  execute, and `tilt ci` still exits 0 reporting success, because every workload
  it did build is healthy. Assertions that never ran cannot fail. Running those
  resources is what `silo ci` is for, so it now says so itself.

  Expect previously-skipped resources to start running locally. In CI nothing
  changes, since `CI` was already set there.

  The `$GITHUB_ENV` export is now skipped with a warning when the variable is
  absent, in both `silo ci` and `silo env` — `CI=true` alone never promised that
  file exists. Passing `--export-ci` explicitly still fails when there is nowhere
  to write, because the caller asked for the export.

## 0.7.0

### Minor Changes

- 55e4054: `silo up` no longer starts a duplicate stack when one is already live.

  Before starting anything, `up` checks whether the Tilt recorded in the lockfile
  is still running (the same liveness check `silo status` uses, so a reused pid
  still reads as dead). If it is, `up` reports that instance -- its ports and
  URLs -- and exits 0 instead of forking a second Tilt onto ephemeral ports.

  `silo up --force` still starts a parallel stack for anyone who wants one. The
  running stack is now moved into a new `disownedTilts` list in the lockfile
  rather than being overwritten, so it keeps a record of the ports it owns:
  `silo status` lists disowned stacks, `silo down` warns that it does not stop
  them, and entries are dropped once the process exits.

  `silo up` now holds an exclusive startup claim (`.silo.startup`) from the
  liveness check until the new pid is recorded, so two concurrent runs cannot both
  get past the guard, and it refuses with `DISOWNED_RUNNING` when a disowned stack
  is running but nothing owns the lockfile. `silo env` keeps disowned ports
  reserved rather than reallocating them or dropping them from the machine-wide
  port registry.

  `silo ci` is unchanged and still errors when an instance is already running.

### Patch Changes

- 36c7b0f: Detect a Tilt running outside silo by the directory it is actually running in.

  The check built the pattern `tilt.*<project root>` and passed it to `pgrep -f`,
  which matches a process's argv. silo starts Tilt with the project root as the
  spawn cwd and a developer's own `tilt up` is just `tilt up`, so the path was
  never in argv and the pattern could not match: `findTiltPidsInDir` always
  returned nothing and the "Tilt already running outside silo" guard never fired.

  Candidates are now attributed by reading each process's working directory
  (`/proc/<pid>/cwd` on Linux, `lsof` elsewhere), and stacks silo started are
  excluded by ancestry and process group rather than by pid alone — the `tilt up`
  under a supervisor is a different pid from the one the lockfile records. The
  error now names the pid it found.

- f14a0e4: Point every repository URL at `alleneubank/silo`, the current owner of the
  repo. The old `0xBigBoss/silo` paths still redirect on github.com, but npm
  compares `repository.url` to `GITHUB_REPOSITORY` verbatim when it generates
  provenance, so the stale owner would fail the publish outright. The plugin
  marketplace id moves with it: install with `silo@alleneubank-silo`.

## 0.6.0

### Minor Changes

- 9ddb96e: Run Tilt under `janitor` so it cannot outlive the silo process that started it.

  `silo up` forwarded SIGINT and SIGTERM to Tilt, but nothing covered the cases
  where no handler runs: SIGKILL, SIGHUP when the controlling terminal closes, or
  a silo crash. Tilt reparented to init and kept holding the instance's allocated
  ports, and because silo allocates a distinct port per instance those orphans
  never collided with a later `silo up` and accumulated unnoticed.

  `janitor` is now a required tool, validated alongside `tilt` at the start of
  `silo up`. Install it from https://github.com/alleneubank/janitor.

  `tiltPid` in the lockfile is now the supervisor's pid; `silo status` and
  `silo down` accept either the supervisor or tilt as the tracked process.

## 0.5.9

### Patch Changes

- a18e6b6: Add a machine-wide port registry (`~/.silo/instances/`) so two silo instances (e.g. different worktrees) get guaranteed-disjoint port sets, even on a cold machine where nothing is bound yet. Before allocating, silo reads peer instances' registered ports and excludes them; after allocating, it registers its own. Registry entries are garbage-collected when their project's `.silo.lock` disappears. Fixes overlapping `NEXTJS_PORT`/`TILT_PORT`/etc. across worktrees.

## 0.5.8

### Patch Changes

- 632d1b1: Fix port allocator to check both `0.0.0.0` and `127.0.0.1` for availability, preventing "address already in use" errors when another silo instance binds a port on loopback only

## 0.5.7

### Patch Changes

- b148243: Document npm-based Tilt extension loading for CI environments and add a regression test to keep the guidance in bundled docs.

## 0.5.6

### Patch Changes

- 1ba52bd: Validate k3d registry `hostFrom*` advertisement overrides against the resolved
  shortened/hash-based k3d registry identity to prevent unreachable hostnames and
  `ImagePullBackOff` during local image pulls.

## 0.5.5

### Patch Changes

- 69b4e02: Fix k3d bootstrap recovery for stale clusters where the registry container is missing, and harden registry health checks to require exact name matches.

## 0.5.4

### Patch Changes

- 0fa4869: Fix release workflow to create GitHub releases by using `changeset publish` instead of raw `npm publish`

## 0.5.3

### Patch Changes

- 8d2a767: Improve registry auto-discovery with k3d metadata lookup, retries, configurable
  ConfigMap fields, external registry advertisement, and registry status details.

## 0.5.2

### Patch Changes

- 6f2e108: Add about blurb and Silo Overseer quote to version output; add screenshot to README

## 0.5.1

### Patch Changes

- 1110836: Add `silo ci` command with CI env export, document remote Tilt extension usage,
  and add CI health checks for the example workloads.

## 0.5.0

### Minor Changes

- Add SILO\_\* env markers for child processes and ship a Tilt require extension for silo-only runs.

## 0.4.1

### Patch Changes

- fix(k3d): shorten cluster names to stay within 32-char limit

  k3d cluster names cannot exceed 32 characters. When `{prefix}-{name}` exceeds this limit, silo now shortens the name using a deterministic format that preserves uniqueness.

  fix(k3d): reconcile registry port drift between lockfile and actual

  When reusing an existing k3d cluster, the allocated registry port in the lockfile may differ from the actual port bound by Docker. Silo now queries the actual registry port via `docker port` and updates the lockfile if drift is detected.

## 0.4.0

### Minor Changes

- d0ef21d: Add support for `random` or `0` port values to always allocate from the ephemeral range (49152-65535), while still reusing lockfile ports across restarts.

  Fix kubeconfig corruption when k3d outputs debug lines with ANSI escape sequences to stdout.

## 0.3.3

### Patch Changes

- Fix knip configuration to ignore changeset binary

## 0.3.2

### Patch Changes

- Clarify k3d agents and loadbalancer in embedded docs

## 0.3.1

### Patch Changes

- Add colored ASCII art to version command (yellow silo, green ground)

## 0.3.0

### Minor Changes

- Rewrite skill for clarity and add 5 new doc topics (hosts, urls, logging, tilt, troubleshooting)

  - Skill now concise and action-oriented with clear triggers
  - Doc system refactored with --list and --json flags
  - Added doc.test.ts for topic validation
  - Version now embedded at build time via src/version.ts

## 0.2.4

### Patch Changes

- Update skill documentation with all doc topics and version command

## 0.2.3

### Patch Changes

- Add comprehensive documentation topics: commands, lockfile, interpolation, ports, k3d, hooks

## 0.2.2

### Patch Changes

- Add version command and profiles documentation topic

## 0.2.1

### Patch Changes

- Fix Claude Code plugin marketplace structure for proper installation

## 0.2.0

### Minor Changes

- Add profile support for environment-specific configuration overrides

  - New `silo profiles` command to list available profiles
  - `--profile` flag and `SILO_PROFILE` env var for profile selection
  - Profile resolution: flag > env var > lockfile > base config
  - Profile switching requires `--force` flag
  - Profiles can override ports, hosts, urls, k3d settings, and hooks
  - `[profiles.x.append]` section for appending to arrays instead of replacing

  Add Claude Code plugin for AI agent integration

  - `.claude-plugin/plugin.json` manifest for marketplace distribution
  - `skills/silo/SKILL.md` with CLI documentation and usage patterns
  - Teaches AI agents when and how to use silo commands
