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
Clean before dropping a generated file, such as disabling k3d after it wrote a
kubeconfig, or changing its path or spelling.

## ROOT_CONFLICT or "Project root or digest collision"

These come from silo 1.4. A newer silo has used this project, and 1.4 no longer
opens it. It deletes nothing. Use the newer silo in this folder. To go back to
1.4, first run `silo down --delete-cluster --clean` with the newer one.

After moving a project folder, silo treats it as a new project. The old record
keeps its ports and names: find it with `silo status --list` and run
`silo release <id>`.

## NAME_CONFLICT / PATH_CONFLICT

Silo does not adopt same-name clusters, registries, networks, volumes,
containers, or files it did not generate. Read-only inspection commands and
identities accompany backend conflicts. Ask the object's owner to resolve it
or choose a different project name. Never delete a peer object to proceed.

Output and custom kubeconfig paths must be literal ASCII project-relative
files. Each generated file needs a path of its own, compared without letter
case. Symlinks among the parent folders, traversal, config files and control
paths refuse.

`PATH_CONFLICT: ... exists and silo did not generate it` names a file of
somebody else at a path silo needs. Move or delete it, then rerun. An env file
that lost its first line, `# Generated by silo`, gives this error too.

`PATH_CONFLICT: ... belongs to PROJECT` for the env file means that another
project writes this file. That project can still use it, or its folder was
deleted without cleanup; then `silo release <id>` frees the path. Otherwise set
`output` in `silo.toml` to a file in another folder of your project, then rerun:

```toml
output = "silo-out/dev.env"
```

Another instance name does not help.

## Generated files were deleted

`git clean -fdx` and `git stash --all` also remove `.localnet.env` and
`.silo.lock`. Run `silo env`: it writes them again, with the same ports and
name. `silo down` and `silo down --clean` work without them.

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
