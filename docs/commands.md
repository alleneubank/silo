# CLI commands

Use `silo help [command]` for options and `silo doc --list` for references.
`--config` selects a config (default `silo.toml`); `--verbose` adds diagnostics.

| Command                                                            | Behavior                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init`                                                             | Create starter config exclusively; refuse an existing file.                                                                                                                                                                                                                                 |
| `env [name]`                                                       | Reserve all identities/files/ports atomically; write the env file and lock. Start no stack.                                                                                                                                                                                                 |
| `up [name]`                                                        | Export, run hooks, prepare owned k3d if enabled, supervise Tilt in the foreground. Matching live up reuses it.                                                                                                                                                                              |
| `ci [name] [-- <tilt args>]`                                       | Same preparation with supervised `tilt ci`; set `CI=true`. Its containers stay for `down`, also after a failure.                                                                                                                                                                            |
| `check [name] -- <cmd>`                                            | Start the stack as `ci` does, run the command, remove the stack as `down` does. See below.                                                                                                                                                                                                  |
| `down`                                                             | Stop the project's processes and remove its containers and networks. The k3d cluster stays.                                                                                                                                                                                                 |
| `down --delete-cluster`                                            | Also delete the k3d cluster and its image cache.                                                                                                                                                                                                                                            |
| `down --clean`                                                     | Also delete the generated files and the record, which frees the ports and names. Refuses while the cluster stays.                                                                                                                                                                           |
| `down --clean --without-docker`                                    | For a Docker engine that no longer exists: stop processes, delete the files and the record, and remove nothing in Docker.                                                                                                                                                                   |
| `prune [--json]`                                                   | Clean up every project whose folder is gone, as `release` does.                                                                                                                                                                                                                             |
| `release <id> [--without-docker] [--json]`                         | Clean up one project whose folder is gone: processes, containers, networks, cluster, files and record.                                                                                                                                                                                      |
| `status [--json]`                                                  | Read authoritative ownership without repair. Supervisor liveness is not Tilt resource health. Lists host-wide slot holders and waiters.                                                                                                                                                     |
| `status --list [--json]`                                           | List allocated project IDs, roots and generations, including missing roots.                                                                                                                                                                                                                 |
| `run [--slot <name>]... [--wait <dur>] [--timeout <dur>] -- <cmd>` | Wait first in, first out for one unit of every named slot, run `on-acquire` then the command in one supervised group, release when it ends. `--timeout` stops the whole group at a deadline (exit 124). Without `--slot`, no config, store or queue. No project lock, generation or Docker. |
| `profiles`                                                         | List configured profiles.                                                                                                                                                                                                                                                                   |
| `doc [topic]`                                                      | Print bundled reference; `--list` or `--json` discovers topics.                                                                                                                                                                                                                             |
| `version`                                                          | Print CLI version.                                                                                                                                                                                                                                                                          |

Use `silo status --list` to find the full project ID for a deleted checkout.
Then run `silo release <id>` from any folder, or `silo prune` for all of them.
Both remove containers, networks and clusters, and never a named volume. They
run only when you call them: a folder on a disk that is not connected looks the
same as a deleted one, so connect your disks first. For a folder that exists,
run `silo down --clean` in it. An unknown or already released ID exits 1.

With `--json`, the listing returns `{schemaVersion: 1, projects: [...]}`.
A successful release returns `{schemaVersion: 1, changed: true, released: {...}}`.
Each listed or released project has `projectId`, `root` and `generation`.
Refusals return `schemaVersion`, `code` and `message`.

`env`, `up` and `ci` accept `--profile` and `--force`, and `check` accepts `--profile`. The profile is the one
from the flag, else the one used last, else none.

A changed name, profile or `silo.toml` applies by itself when the project is
`reserved` or `stopped`; otherwise run `silo down` first, with
`--delete-cluster` if there is a cluster. Ports whose setting did not change
keep their numbers while they are free. Comments, the order of entries, other
profiles and `[slots]` do not count as a change. `--force` chooses all ports
again and goes back to the base config, unless `--profile` names another.

Without a name, a folder keeps the name it has. A new one gets the folder's name
and four characters derived from its path, so the same folder gets the same name
again after `down --clean`, and with it the data in its named volumes. If the
name is taken at that moment, the folder gets the next one, and volumes under
its earlier name stay but are not used. So do those of a random name from silo 1.4
once the project is cleaned. Give a name yourself when the data matters.
Parallel stacks need separate folders and names.

`env`, `up`, `ci`, `check` and `down` ignore these variables from the shell, so that
another project's values cannot change the setup:

- `SILO_PROFILE`: use `--profile`.
- `TILT_PORT`: name it in `[ports]`.
- everything that begins with `COMPOSE_` or `K3D_`: set it in the Tiltfile.
  Compose still reads the `.env` file beside its Compose file by itself.

silo sets its own values for them, and a warning names the ones it ignored.
All other variables reach hooks and Tilt. With `[k3d]`, silo also sets
`KUBECONFIG`. `DOCKER_HOST` and `DOCKER_CONTEXT` choose the Docker engine.
`silo run` passes every variable on.

`silo prune --json` returns `schemaVersion: 1`, `changed`, `pruned` (an array of
`{projectId, root}`) and `failed` (the same with `code` and `message`). It goes
on after a failure and exits 1 when `failed` is not empty.

`status` shows the state of the project as `phase`:

| `phase`            | Meaning                                                 | Next                                   |
| ------------------ | ------------------------------------------------------- | -------------------------------------- |
| `reserved`         | Ports and names are reserved; nothing was started       | `up`, `ci`                             |
| `running`          | A process of the project lives                          | `down` to stop it                      |
| `retained`         | Stopped; its containers or cluster can still be there   | `up`, `ci` or `down`                   |
| `stopped`          | Stopped and removed; ports and names stay reserved      | `up`, `ci`                             |
| `cleanup-required` | A start or a cleanup did not finish; `problem` says why | `down`, again if it failed, or `check` |

`ci`, `down`, `ci` keeps ports and names. So does `down --delete-cluster`
between two starts. After `down --clean`, status reports `project: null`.
Every cleanup can be repeated: after a failure or a crash, run the same command
again.

What `down` removes is what Docker shows as the project's own: objects with
silo's label `io.silo.project`, or with the Compose project name or k3d cluster
name that silo gave the project. It never removes a volume, except the
cluster's image cache. Anonymous volumes go with their container.

Project commands create and keep the SQLite store at format 3, the format
silo 1.0.0 uses. The first `silo run` on the host adds the slot tables in place
and raises the store to format 4, with no downgrade. After that, silo 1.0.0
refuses the store with `LEASE_STORE_UNAVAILABLE: cannot open …; allocation
refused`, including `status` and `down` of stacks it started: that message
means a newer silo upgraded the store, and the fix is to upgrade silo, not to
delete the store. Read-only status reads a format-3 store as holding no slot
runs.
Format-1 and format-2 stores refuse without migration/reset; format-2 clients
also refuse format 3. Drain the matching old proposal and resolve its resources
before owner-led recreation.

## Checks: `silo check`

```bash
silo check -- bun test e2e
```

silo starts the project's stack, runs the command in the project's folder with
the project's variables, and removes the stack when the command ends. The exit
status is the command's.

| When                                     | What silo does                                | Exit status     |
| ---------------------------------------- | --------------------------------------------- | --------------- |
| The command ends                         | Removes the stack                             | The command's   |
| The same check runs here already         | Refuses with `BUSY` and the process number    | 1               |
| `silo up` runs here                      | Refuses with `ALREADY_RUNNING`                | 1               |
| The stack does not start                 | Removes what did start                        | 1               |
| Ctrl-C, SIGTERM or SIGHUP                | Stops the command, then removes the stack     | 130, 143 or 129 |
| The same again, a second or more later   | Ends at once                                  | 130, 143 or 129 |
| silo was killed, or the computer crashed | The next `silo check` here cleans up first    | The command's   |
| The stack cannot be removed at the end   | Warns. The next `silo check` here tries again | The command's   |

- **It cleans up before it starts, too.** A stack that you started with `silo ci`
  and left in this folder goes as well: silo cannot tell it from what a killed
  check left.
- **What stays:** ports and names, data in named volumes, and the k3d cluster,
  which makes the next start faster. `--delete-cluster` deletes the cluster. A
  check that needs an empty database empties it itself, for example in a
  `pre-up` hook.
- **Two checks at once** need two folders with a `silo.toml` each, because a
  folder has one stack.
- **Output:** the command has stdout to itself. silo and Tilt write to stderr.
  The command gets no stdin.
- **silo in the command:** `status` and `run` work in this folder. `env`, `up`,
  `ci`, `check` and `down` answer `BUSY`. The variables of the env file are
  already set.

## Slots and `silo run`

```text
silo run [--slot <name>]... [--wait <duration>] [--timeout <duration>] [--kill-after <duration>] [--json] -- <command> [args...]
```

A slot is a host resource several projects share, such as a simulator, an
emulator or a GUI session. The project declares what isolation each slot needs
in `silo.toml` (`[slots.<name>]`: `cap`, `env`, `on-acquire`, `ports`; see
`silo doc config`), including a default `cap`, so a new host needs no setup.
A host operator may override any cap in `<account home>/.silo/host.toml`,
resolved through the native account home like the store:

```toml
[slots]
ios-simulator = 1   # this host takes one simulator, whatever projects declare
gui-session = 0     # this host has no GUI session
```

A slot's cap comes from, in order:

1. the host file's entry, up or down; `0` turns the slot off on this host;
2. otherwise, when the requesting project declares a default for this OS, the
   smallest default among the requesting run and every run holding or waiting
   for the slot, so one project cannot push the host past what another queued
   project declared;
3. otherwise none: `run` refuses with `SLOT_UNAVAILABLE` (exit 2) before any
   effect, naming the slot, the `silo.toml` and the host file.

A `--slot` name the project does not declare also refuses with
`SLOT_UNAVAILABLE`. `silo status` shows each slot's cap and its source
(`host`, `project`, or `project (smallest of N)`); `--json` adds `capSource`,
`hostFile` and `projectCaps` (`[{ root, cap }]`); `cap` is `0` for a slot the
host turned off and `null` for one nothing caps. A host-file `0` is new: silo
1.2.0 rejects a host file containing it, for every slot, so upgrade every
silo on the host before writing one.

`run` joins the queue with one durable ticket and waits. Tickets are granted
first in, first out: a run takes a unit of a slot only while more units are
free than earlier waiters need from it. Several slots are granted together in
one transaction or not at all, so two runs naming the same slots in opposite
orders cannot deadlock. Waiting holds nothing. While waiting, `run` prints
which slot and holder it waits on, once and again when that changes. `--wait`
bounds the wait (`500ms`, `30s`, `5m`, `2h`; a bare number is seconds); when it
runs out, `run` leaves the queue and exits 75 with `SLOT_WAIT_TIMEOUT` naming
the slot and its holders. Without `--wait` it waits until granted or signalled.

On grant, `${slot}` is the unit index (`0 .. cap-1`, stable per unit), and a
slot with `ports = N` holds a contiguous block of N host ports, `${ports.0}`
to `${ports.N-1}`. Port blocks share the `host-port` domain with every
generation's port claims and come from outside the kernel's live ephemeral
range. Each `on-acquire` step then runs with `/bin/sh -c` in the project root
with the slot env, followed by the command, in one Janitor-supervised process
group. A failing step stops the run: the command never starts, the units are
released, and `run` exits with that step's status and `SLOT_ACQUIRE_FAILED`
naming the step and the tail of its stderr. There is no `on-release`: reset on
acquire also covers a holder killed with SIGKILL.

`run` exits with the command's status. Without `--json`, a command that itself
exits 2 or 75 is indistinguishable from `SLOT_UNAVAILABLE` or
`SLOT_WAIT_TIMEOUT` by status alone; use `--json` (an error has `code`, a
result has `run.exitCode`) when that matters. The command's stdin is not
connected. SIGINT or SIGTERM leaves the queue while waiting, or stops the whole
group while running, and exits 130 or 143. The command runs in its own process
group, so a terminal's Ctrl-C reaches it as Janitor's SIGTERM to the group,
followed by SIGKILL after the `--kill-after` grace (5 seconds by default), not
as SIGINT.

The host file is re-read and caps resolved on every grant attempt, so lowering
a cap applies to runs already queued; units already held above the new cap stay held until released.
A waiter that cannot prove a holder gone (permission denied, or an unreadable
identity) keeps waiting and says so once. Each waiting pass also releases, under
the same proof, up to eight rows of other slots whose `silo run` process is
gone, so a crashed run of a slot nobody requests does not hold its port block
forever. The executor retries recording the command's completion within a
bound while the store is busy; if it still cannot, the run keeps the command's
exit status from the supervisor. Legacy registry state (`LEGACY_STATE`) refuses
a run only when a requested slot declares `ports`. Waiting costs one store
transaction plus one `ps` per live contending holder per poll, polled at most
once a second; with many contenders a handoff can take up to a second. Units are released by the run once its
supervisor has exited on its own and its group has no member; otherwise the
run fails with `RUN_STOP_INCOMPLETE` and they stay held (see below). A later `run` contending for the same
slot releases a holder once its recorded processes are proved gone (`ESRCH`,
or a start identity that differs from the recorded one) and its group has no
member; uncertain liveness keeps the claim. It also drops the ticket of a
waiter that is gone. No expiry or force takeover exists.

`run` does not take the project's operation token: several runs from one root
proceed concurrently, bounded only by caps. It needs no generation, env file,
Tilt or Docker. With `--json`, the command's stdout goes to stderr and stdout
carries one schemaVersion-1 result:

```json
{
  "schemaVersion": 1,
  "run": {
    "id": "…",
    "root": "/repo",
    "command": ["./e2e.sh"],
    "slots": [{ "slot": "phone-ports", "unit": 0, "ports": [49140, 49141] }],
    "waitedMs": 1520,
    "exitCode": 0,
    "timedOut": false,
    "released": true
  }
}
```

### Deadlines and runs without slots

`--timeout` bounds a run from its grant: every `on-acquire` step and the
command, not the time spent waiting for slots (`--wait` bounds that). It takes
the same durations as `--wait`, from 1 second to 7 days. At the deadline silo
stops the command's process group, children and grandchildren included, and,
through Janitor, the descendants that left it with `setsid` that Janitor proves
still descend from the command: SIGTERM, then SIGKILL after the grace. It then releases its slots as
after any exit and exits 124, like coreutils `timeout`; with `--json`,
`run.timedOut` is `true` and `run.exitCode` is 124. A process that double-forks
and calls `setsid` before the deadline is no longer a descendant and escapes.

`setsid` descendants are reached only by a stop (deadline or interrupt). When
the command exits on its own, its executor is already gone by the time Janitor
drains, so a `setsid` descendant it left behind is never signalled, and the run
still releases its slots and reports the command's status while that process
lives. This is a documented escape: a command that starts a daemon with
`setsid` must stop it itself.

The deadline counts as a timeout only if the command is still running when it
passes. A command that exits first keeps its own status, even while left-over
members of its group are still being drained. Whichever comes first, the
command's exit, the deadline or a Ctrl-C, decides; a later signal does not
change the outcome.

`run` reports a stop only once Janitor has exited on its own and the command's
process group has no member. If Janitor is killed, or does not finish draining
within the grace plus 5 seconds, silo kills it and stops the group itself:
SIGTERM, the grace, then SIGKILL, and only while the command's executor is
still running, since its life is what keeps the group ID from naming another
group. Without Janitor, silo cannot prove that descendants which left the group
with `setsid` are gone. Every such end, and any group that still has members,
fails with `RUN_STOP_INCOMPLETE` (exit 1) instead of a result: `--json` names
the `cause` (`exited`, `timed-out`, `interrupted`) and the `reason`
(`supervisor-lost`, `leader-exited`, `group-survived-kill`,
`group-outlived-supervisor`, `liveness-unknown`), and any slots stay held
until a later run proves the group gone. `run` notices the executor's exit even
when Janitor is stalled and has not reaped it, with or without `--timeout`, so
a stalled Janitor never holds a run open. Each `ps` read silo makes during a
run runs in its own process group, so a Ctrl-C to the caller's group cannot
end it; a read that fails or is killed is retried, and if the executor's state
stays unreadable the run reports `liveness-unknown` rather than guessing.

`--kill-after` sets the grace between SIGTERM and SIGKILL for every stop of the
group: a deadline, an interrupt, or the drain of members left behind after the
command exits. It takes 1 second to 10 minutes and defaults to 5 seconds. The same grace
applies when Janitor is lost and silo signals the group itself. How long `run`
waits for a stopped group follows it: the grace plus 5 seconds.

Without `--json`, a command that itself exits 124, 130 or 143 looks the same
by status as a timeout or an interrupt; use `--json` (`run.timedOut`, or an
`INTERRUPTED` error) when that matters.

Unlike wrapping the command in `timeout -k`, which moves it into a new process
group, `silo run` itself stays in its caller's group: a terminal's Ctrl-C or a
task runner's signal to its group reaches silo, which stops the command's group
and exits 130 or 143. SIGHUP ends silo itself; Janitor then drains the group,
and a later run releases any slots it held.

With no `--slot`, `run` is a plain supervised run: it reads no `silo.toml` or
host file and opens no store, so it needs no slots, caps or Docker. The command
runs in the directory of `--config` (the current directory by default), and
`--wait` is refused because there is nothing to wait for. Task runners can wrap
every task the same way:

```bash
silo run --timeout 20m -- zig build test
silo run --slot ios-simulator --wait 30m --timeout 1h -- ./e2e.sh
```

`status` (and `status --json` under `slots.list`) lists each capped or queued
slot with its cap, holders (unit, root, command, silo run PID, group, since) and
waiter count. An unreadable host file or slot queue is reported in
`slots.problem` (`code`, `message`) and never fails the project status or the
JSON result of `env`, `up`, `ci` or `down`. A holder whose recorded processes are gone but whose row a
contender has not yet released shows `ended (releasing)`; status never
releases it.

`ci --timeout 300s` forwards the timeout. Passthrough cannot override managed
listener ports/hosts or an explicit web mode. `env`/`ci --export-ci` require
`GITHUB_ENV`; automatic CI export warns and skips if it is absent.

`--json` lifecycle responses carry `schemaVersion: 1`, `legacy`, `changed`
and the current project. Errors carry a stable `code` and message, with
read-only listings for `LEGACY_STATE`. Diagnostics go to stderr.

On macOS, results and errors of `up` and `ci` also carry the check for other
programs on the project's ports:

```json
"portCheck": {
  "complete": true,
  "listeners": [{ "name": "APP_PORT", "port": 3000 }],
  "unchecked": [{ "name": "API_PORT", "port": 3001 }]
}
```

- `complete`: the check finished. If it is `false`, both lists are empty and any
  port may be taken.
- `listeners`: another program may already be using these ports.
- `unchecked`: silo did not check these ports, because a running container of the
  project publishes them or uses host networking. Another program may use them
  too. This is normal when the project's containers already run, such as on a
  second `ci`.

A listener does not change the exit status. **A script that must not reach
another program goes on only if the command succeeded, `complete` is `true`,
`listeners` is empty, and none of the ports it needs is in `unchecked`.** If a
port it needs is in `unchecked`, run `silo down` and start again: `down` removes
the project's Compose containers, so the next start checks their ports. This
example runs `down` first, for a script on macOS with `jq` that needs two ports:

```bash
silo down || exit 1
result=$(silo ci --json) || exit 1
jq -e '.portCheck | .complete == true and .listeners == [] and
  (any(.unchecked[].name; IN("APP_PORT", "API_PORT")) | not)' <<<"$result" >/dev/null ||
  { echo "Another program may be using a port of this project" >&2; exit 1; }
```

`silo down` keeps a k3d cluster, so the ports that its containers publish stay in
`unchecked`: `K3D_API_PORT`, `K3D_REGISTRY_PORT`, and any port that `k3d.args`
publishes. If the script needs one of them, use `silo down --delete-cluster`,
which deletes the cluster. What an empty result can still miss is in
`silo doc troubleshooting`.

Without `portCheck`, do not conclude anything; the example then stops. silo does
not check on Linux, when `up` finds its stack already running, or when the
command fails earlier. An interrupted `ci` never carries it, even after a
finished check; an interrupted `up` carries it only if the check had finished.

`up` prints its JSON when Tilt ends. The warning on stderr comes before the start.

Interrupting `up`, `ci` or `down` with SIGINT, SIGTERM or SIGHUP (closing the
terminal) exits 130, 143 or 129 and names `status` and `down` as the next steps. With `--json`, it returns one
`INTERRUPTED` error with a top-level `signal` field. The first interrupt stops
`up` during hooks, k3d setup or Tilt using the same owned-group stop deadline.
`ci`'s supervisor stops its group after the CLI exits. Then run `down`, or start
again if `status` shows `retained`.
A signal after final JSON emission starts preserves that result and its exit status.
Normal JSON output handles pipe backpressure for up to 30 seconds. During that
flush, interrupts preserve the selected result. A reader stalled longer than
30 seconds gets a nonzero exit; a failed output stream receives no second object.

Status preserves stored fields under `project`. Separate `launchStatus` entries
report `launchId`, observed `state`, `groupsAbsent` and a provenance-checked
`completion` (or null). `completed` has a known result, `terminated` has none,
`unconfirmed` means that no process was started, and `live-or-unknown` proves
neither completion nor readiness. `operationOwnerAbsent` identifies a dead silo
process that was working on the project. `cleanupRequired` is true when `down`
is needed. `resources` and `sinks` are always empty lists; ask Docker instead.
Status changes nothing and does not need Docker.

Launch identity observations share a 30-second startup budget, capped at the
finite command's run budget, followed by the durable grant checkpoint. The
executor waits up to 45 seconds for that grant. The command's execution timer
still starts after grant. Status text, `up` and `down` allow up to 30 seconds
per recorded supervisor identity check under load.

`doc` embeds the Markdown references in every build. Topic output works when
the JavaScript bundle or standalone executable is copied outside the repository.

`env`, `up`, `ci`, `check`, `down` and `status` run the host-wide legacy refusal before
store, file, directory or tool effects. Follow `silo doc ports` for the
mandatory host cutover procedure; there is no migrate operation.
