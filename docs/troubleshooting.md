# Troubleshooting

After a failed `ci` or while a Compose `up` is live, use `down --clean` to stop
the recorded group and capture its finished owned producers before exact-ID
cleanup. The producer's recording is sealed before deletion, so a retry cannot
adopt a same-name replacement. Missing non-delete completion facts, inherited
mount ambiguity and unsupported provenance still retain claims.

A k3d create with a known failed exit records its labelled partial outputs before
reporting the error. Use `down --delete-cluster` for exact cleanup, including
its directly created image cache when its durable creation receipt still matches
and no container references it. A cache left before receipt requires its owner. A failed network
or volume create with no output can reconcile through complete namespace
verification. Missing create completion facts remain unresolved.

Resolved launch history is compacted at the 1024-record limit. `STORE_FULL` then
means unresolved processes or effects occupy capacity; inspect their exact
recorded targets and restore the original engine before retrying. Do not delete
ownership state to clear the limit. Resource/mount audit history is retained.

A failed exact-ID delete can recover after the target disappears independently.
Retry down on its recorded engine. A lost completion may show a `resolved` /
`target-absent` launch with null exit code; this is an absence proof, not a
successful tool exit. Unknown creates remain unresolved.

A store at format 4 was upgraded by a newer silo's first `silo run`. silo 1.0.0
refuses it with `LEASE_STORE_UNAVAILABLE: cannot open …; allocation refused`,
even for `status` and `down`. Upgrade silo on that host; do not delete or
edit the store. There is no downgrade.

Unreleased proposal SQLite formats 1 and 2 are incompatible with format 3 and refuse
with `LEASE_STORE_UNAVAILABLE` before application mutation. SQLite may first
recover an interrupted transaction. Read-only status cannot perform that recovery;
use `down` to recover a supported store. Use the matching old
proposal to drain its projects; any real store recreation belongs to a separately
authorized host cutover. Do not delete an unrecognized store to clear the error.

Use `silo status --json` and the error's code before changing anything.
Errors preserve ownership when absence or attribution cannot be proved.

## LEGACY_STATE

All allocation/lifecycle commands, including read-only status, refuse with a
listing of old JSON registry entries or a legacy root lock. JSON output has
`code: "LEGACY_STATE"`, `found` and `changed: false`; status exits nonzero.
Malformed and lock-only entries block too. Nothing is migrated, deleted,
recreated or automatically stopped.

Before the host's first new allocation: announce cutover, upgrade or retire
every permitted old invocation, and wait for every old operation to finish.
Each project owner must stop and recreate its ephemeral environment. An old
command paused before publication must be drained before the clean scan.
Do not clear someone else's entry, run an old client after cutover, or change
HOME to evade the refusal. See `silo doc ports`.

Each listed registry entry says which step clears it. silo 0.x names an entry
after the SHA-256 of its root's resolved path when it was written, and its
`down` removes only the entry named after the root's resolved path now:

- **reachable**: stop it with that project's own silo 0.x (`silo down --clean`
  in its root).
- **moved**: the root now resolves elsewhere (it became a symlink, or a parent
  did, or it moved), so no 0.x `down` can remove the entry. **Root missing**:
  the root is gone, with the same result. For either, check that its listed
  ports and PIDs are not in use, then delete the file by hand.

Host cutover checklist:

1. Run `silo status` (any 1.x) and clear each listed entry as above.
2. Upgrade every project that still runs silo 0.x: its pinned version (mise,
   package.json) and, for unpinned projects, the host's global silo. Check with
   `silo version` in each project root. A 0.x `up` after cutover writes a new
   entry and blocks the host again.
3. Allocate with silo 1.x.

## BUSY / ALREADY_RUNNING / CONFIG_CHANGED

`BUSY` means another operation owns this root. Wait for that operation; there
is no timeout-based lock stealing. A repeated matching live `up` reports the
existing instance and exits successfully. A changed name/profile/config or
`--force` cannot disown it. Run `down` to reconcile first. For a retained
cluster use explicit `down --delete-cluster` if deletion is intended.
Then reconfigure the stopped generation with `--force`, or use `--clean` to
retire it. Parallel stacks need separate roots and names.
Clean before removing a generated-file role, such as disabling k3d after it
published a kubeconfig, or changing any recorded path's spelling. Silo retains
the prior generation until its recorded snapshots are cleaned.

## ROOT_CONFLICT

Unmoved projects recover automatically when a volume's `st_dev` changes across
a restart or remount (including rows written by silo 1.4.0–1.4.5 that have
published snapshots): `silo status` verifies continuity read-only, and the next
writable command (`env`, `up`, `ci`, `down`) refreshes the stored device
numbers atomically. A project pinned to silo 1.4.0–1.4.5 still fails with
`ROOT_CONFLICT` after each restart until a newer silo runs a writable command
in that root (`status` is read-only and does not rewrite the store); once
refreshed, 1.4.0–1.4.5 works on that project again until the next restart.

When a real conflict occurs (an unmounted disk, a different directory inode,
missing or unverifiable snapshots after a device change, an older 1.4.x record
that never exported snapshots, a moved directory, or a busy peer), silo refuses
and names the project ID and what it observed:

- **Unmounted disk (check first):** if the project or conflicting peer lives on
  a separate volume that is not mounted, attach that disk first before
  considering `silo release` (an unmounted path looks missing to `release`).
- **Active peer operation:** wait for the peer's operation to finish (or
  recover it with `silo down` in the peer's root once its process is absent),
  then retry.
- **Older 1.4.x record with no exported snapshots:** if a 1.4.0–1.4.5
  allocation failed before exporting `.localnet.env`/`.silo.lock` and the
  volume's `st_dev` changed, silo refuses rather than matching on age alone
  (only reserved ports and names are held). Move the directory aside, run
  `silo release <id>` from another directory (this permanently gives up its
  ports, names and ID), move the directory back, and rerun `silo env` or
  `silo up`.
- **Moved, edited, or deleted directory/snapshots:** restore the original
  directory or snapshots and run `silo down --clean`. Only if the original
  directory was permanently deleted: move any replacement directory aside,
  remove any recorded snapshot files still on disk (including any default
  kubeconfig in `~/.kube`), and run `silo release <id>` — release permanently
  gives up the project's ports, names and ID, and leftover snapshot files moved
  back fail with `PATH_CONFLICT` until removed. On macOS APFS, backdating a
  project root's timestamps (such as `touch -t`) also moves its birth time back,
  so a project with no exported snapshots refuses after a device change and
  needs the same move-aside and `silo release <id>` step. Run
  `silo prune --json` to remove unallocated, unlocked records for missing roots.

## NAME_CONFLICT / PATH_CONFLICT / PATH_CHANGED

Silo does not adopt same-name clusters, registries, networks, volumes,
containers, or unreceipted output files. Read-only inspection commands and
identities accompany backend conflicts. Ask the object's owner to resolve it
or choose a different project name. Never delete a peer object to proceed.

Output and custom kubeconfig paths must be literal ASCII project-relative
files. Separate roles cannot alias the same physical target, including case
variants. Symlinks, hardlinks, traversal, config files and control paths
refuse. A replaced snapshot or parent directory is not deleted. Restore the
owner's original recorded object only when its identity is understood; do not
edit `.silo.lock` or the SQLite store to manufacture permission.

`PATH_CONFLICT: file-target/... belongs to PROJECT` for the env file means that
another project has claimed this file name in this folder. That project can
still use the file, or its folder was deleted without `silo down --clean` and
the file system gave the folder's number to yours. In both cases, set `output`
in `silo.toml` to a file in another folder of your project, then rerun:

```toml
output = "silo-out/dev.env"
```

Use a new folder, or one kept for silo output. Another instance name does not
help. Leave the current folder where it is: other projects can have files in it
that silo recognizes by the folder's number. If the new folder is refused too,
choose one more.

## Generated files were deleted

`git clean -fdx` and `git stash --all` also remove silo's `.localnet.env` and
`.silo.lock`. After that `silo env`, `up` and `down` refuse, with
`PATH_CHANGED` or, when the output folder is gone too, with `ENOENT`. If the
files are only out of sight because a disk is not attached, attach it instead
of following these steps.

The steps give up the old reservation and make a new one. The name can stay.
The project ID changes, and so may every port that has no fixed number in
`silo.toml`. A fixed number is kept while that port is free.

1. In the project folder, run `silo status` and note the ID after `Project:`.
2. After `git stash --all`, run `git stash pop` first. The files it brings back
   are copies that silo does not accept. Delete them, or the file at your
   `output` path if you set one:

   ```bash
   rm .localnet.env .silo.lock
   ```

3. Move the folder aside, release the project, and move the folder back:

   ```bash
   cd ..
   mv my-app my-app.aside
   silo release PROJECT_ID
   mv my-app.aside my-app
   cd my-app
   silo env NAME
   ```

If `silo release` answers `snapshot file still exists at` and a path, the
project's kubeconfig was left behind. Delete that file and run `silo release`
again.

With any other `CLEANUP_REQUIRED`, move the folder back. The project keeps its
record, and these steps do not help it. This happens when:

- a k3d cluster is still recorded for the project, or
- Tilt is still running, or was stopped with Ctrl+C and `silo down` had not
  finished before the files were deleted.

There is no supported way out for such a project today. To avoid it, run
`silo down --clean` before `git clean` (`silo down --delete-cluster --clean`
with a cluster), or spare the files:

```bash
git clean -fdx -e .localnet.env -e .silo.lock
```

## PORT_BIND_CONFLICT

A native process occupied a claimed port after probing, or a backend published
an unclaimed port. Claims and snapshots keep their assignment. The listener
is not killed and its HTTP response is not treated as readiness. Identify
and resolve it through its owner, then run `down` to reconcile. A remaining
TCP/UDP listener blocks clean and reallocation.

## "Another program may already be using ..."

On macOS, `up` and `ci` print this warning when a program already listens on one
of the project's ports, and then start as usual. Nothing is wrong if that is
intended, such as an app run by hand on its assigned port.

**The warning comes at the first start. When the project's containers already
run, a second start cannot see the other program and prints nothing, even if that
program still answers.** Run `silo down`, then start again, to see the warning
again.

If it is not intended, clients may reach that program instead of the project. In
our tests, OrbStack started a container on a taken port without an error, and
`docker ps` showed the port as published. **The exit status does not show it
either: a script that reads only the exit status of `silo ci` still sees
success.** With `--json`, read `portCheck` as described in `silo doc commands`.

1. Run the two `lsof` commands from the warning. In the UDP list, `->` marks a
   connected client, not a listener; the command leaves those out.
2. Check that the listener is not the project's own, such as a container that
   was restarting during the check. This lists the containers that publish the
   port:

   ```bash
   docker ps --filter publish=<port>/tcp --filter publish=<port>/udp \
     --format 'table {{.ID}}\t{{.Names}}\t{{.Ports}}'
   ```

   In `PORTS`, the number before `->` must be the port from the warning, or a
   range that contains it, and `/tcp` or `/udp` must match the `lsof` command
   that showed the listener. `NAMES` shows whose container it is. If `lsof` shows OrbStack, the port
   belongs to a container or Linux machine; do not stop OrbStack itself.
3. If it is another program, free the port through its owner. Until then, silo
   refuses to move the project to another port (`--force` after a change of
   `silo.toml`) or to clean it (`down --clean`), with `CLEANUP_REQUIRED`.
4. Then bring the project back on that port:
   - **The list in step 2 shows a container of the project:** run
     `docker restart <ID>`. In our tests, OrbStack did not publish the port again
     by itself. The container keeps its ID, so silo still owns it.
   - **Anything else,** such as `TILT_PORT` or a program that Tilt runs: use
     silo in the warned project's folder, or with the same `--config` as the
     start. Run `silo status` and check that `Instance` names that project;
     `silo down` stops whichever project it finds. If the start failed or the
     stack still runs, run `silo down`. Then start again.

   Check that the project answers on both `localhost` and `127.0.0.1`: another
   program can hold only one of them.

The warning misses the programs below. With `--json`, `unchecked` names the ports
of the first three:

- a program beside a running container of the project that publishes the port
- every program, while a container of the project uses host networking
- a program that took the port of a container of the project which stopped during
  the check: silo looks at the containers and at the ports at different moments
- a program that takes the port after the check, for example while a container
  restarts during `up`
- programs of other user accounts

"Could not check this project's ports" means that the check failed or took over
two seconds. The start continues.

## CLEANUP_REQUIRED

After Ctrl+C, inspect `status`. A reconciled `retained` instance can restart
with `up` and reuse its cluster. `cleanup-required` or an absent operation owner
requires `down` before restarting: a stopped process alone does not establish
reconciliation. Interrupts during preparation can leave partial resources;
run `down --delete-cluster --clean` to remove owned cluster resources and release
claims, or plain `down` to reconcile while retaining resources.

Retained resources, uncertain requests, missing executor completion facts or
live/unknown groups prevent claim release. `status --json` lists the recorded
launches, exact objects and problem. `down --clean` keeps snapshots and claims
when proof is incomplete. `down --delete-cluster --clean` deletes only exact
owned Docker IDs. Cleanup never evaluates the Tiltfile, runs teardown hooks or
delegates a project-wide deletion. An uncertain request cannot
be cancelled by process death or an empty listing. Escalate with those facts
rather than deleting the ownership store.

Container receipts include `anonymousVolumes` with each mount's name, creation
time and destination for audit, never deletion authority. `down` removes exact
receipted Compose container IDs with their anonymous volumes, then exact network
IDs. Explicit cluster deletion does the same for k3d containers. Named
mounts and anonymous volumes another container still references remain intact.
Ordinary down retains k3d's image cache. Explicit cluster deletion removes only
a cache directly created and durably receipted by this allocation, after the
executor revalidates its active store receipt, exact identity, creation token,
recorded labels and engine, and proves no container references it. Mismatches
return CLEANUP_REQUIRED with claims retained. A container that references the
cache is named in the error and in `status`'s problem; resolve it with its
owner, then rerun `down --delete-cluster --clean`. Plain `down` keeps the cache. Other named/observed volumes
still require their owner. Docker has no conditional volume delete; external
replacement after the final inspection remains a disclosed API race.

If another tool removed a parent without its volumes, or a shared mount remains,
Silo reports each surviving name as leaked and never deletes it by name. The
reported object may be replacement data. Plain down keeps the allocation and
records the problem; clean and forced replacement refuse while that name is
present. Resolve the data with its owner independently, then retry. Removing a
borrower alone does not grant Silo cleanup authority for a missing parent.
Inherited `volumes-from` provenance refuses before removal because Docker can
delete an inherited anonymous volume when its last user is removed. Never
prune or delete an unrecorded volume to clear a Silo error.

An interrupted or short CI environment append keeps its sink receipt and
claims even through `down --clean`; cleanup cannot undo or replay an uncertain
append. Inspect the runner file with its owner and preserve the recorded state
when escalating. A failed parent-directory sync remains pending even when a
rename or unlink is visible; retrying recovery must sync the parent successfully.

## ENGINE_UNAVAILABLE / ENGINE_CHANGED / STORE_ERROR

A failed query is not proof of absence. Restore the original local Docker
endpoint and engine before reconciliation. Remote engines are unsupported.
SQLite busy, corrupt or unknown-version state refuses without resetting
another project's claims. Preserve the original state and collect the error;
never create a replacement empty store as a repair.

## Tool/config errors

Use Bun 1.4.5, Tilt, Docker, and optional
k3d/kubectl on PATH. Read `silo help <command>` or `silo doc config` for invalid
arguments and profile names. `--config` selects the project through the
config's directory. `silo init` refuses an existing config.

`LAUNCH_FAILED` includes the supervisor's exit status and diagnostic when it
exits before the grant handshake. silo runs its own Janitor 0.3.4 and never
looks for `janitor` on PATH. On first use it copies that binary to
`~/.silo/janitor/<version>-<digest>/janitor` in the account's home; a
`LAUNCH_FAILED` naming that path means the copy could not be written there.
Platforms other than macOS and Linux on arm64 or x86_64 have no bundled
Janitor. `SILO_JANITOR=<path>` runs another Janitor binary instead, for testing
a Janitor build.
