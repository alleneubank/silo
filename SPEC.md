# silo specification

Silo coordinates ephemeral Tilt/k3d development projects on a shared local
host. Its allocation domain is one operating-system account and one local
Docker engine. It prevents accidental collisions, peer cleanup and unsafe
reuse during crashes. Trusted local users, config, hooks and tools are the
threat model; malicious same-account writers and other hosts/accounts are
outside it. Silo does not create a private runtime, network daemon or proxy.

## Atomic allocation

The authoritative store is `<native-account-home>/.silo/leases.sqlite`,
independent of invoking `HOME`. Bun 1.4.5 was observed
to make `os.userInfo().homedir` follow HOME, contrary to its documented API;
the implementation queries `getent passwd <effective-uid>` on Linux and
`dscacheutil -q user -a uid <effective-uid>` on macOS, refusing missing or
ambiguous answers. SQLite rollback journaling, full synchronous
writes, foreign keys and bounded busy waits protect local durable state.
Unknown schemas, corruption, missing expected state and failed queries refuse;
there is no empty-store fallback. Runtime CLI/env store overrides do not exist.
Tests inject a private constructor store or run in a disposable OS account.

Project-only use creates and keeps stores at format 3, the released format.
The first `silo run` on the host adds the slot tables to the store in place, in
one transaction, and raises it to format 4 (owner decision 2026-11-16); this
additive step is the only upgrade and has no downgrade. Format-3 clients then
refuse the store before application mutation rather than allocate ports
without seeing slot port blocks. Every slot-table read is guarded by the
format, and read-only status reads a format-3 store as holding no slot run. Format-1 and format-2 proposal
stores are refused before application mutation; no migration or reset occurs.
Format-2 proposal clients also refuse format-3 stores before application
mutation. SQLite may recover an interrupted transaction before schema
validation. Every command allows this native rollback recovery, also status,
whose connection refuses writes of its own. A store file without content,
which another process is creating or was killed creating, counts as no store.
Owners must drain the matching old proposal and resolve its remaining
resources before recreating its disposable store. Config version 1, snapshot
version 2 and JSON response version 1 are separate.

A single constructor commits each generation's declared ports, final rendered
identities, namespace prefixes and file targets in `BEGIN IMMEDIATE`.
Claims have non-null unique `(domain, resource)` keys and foreign-key owners
(project ID, generation). Prefix claims conflict on overlap as well as exact
identity. No replace/upsert can take a peer's claim. Inspections never expire,
release, repair or garbage-collect peer state.

Port selection tries defaults in declaration order, then 1024–65535 from the
top down; `random`/`0` skips defaults. No new allocation, default or fallback,
takes a port inside the kernel's live ephemeral range, read at allocation
(`net.inet.ip.portrange.first..last` on macOS, `net.ipv4.ip_local_port_range`
on Linux; unreadable refuses). Existing generations keep their published ports. Native TCP/UDP probes across IPv4/IPv6 are hints.
Only the transaction grants ownership. A losing port contender retries;
explicit name/path conflicts refuse. A generated name is the folder's name,
cut to 58 characters, and four characters derived from the folder's canonical path and the attempt; a
name that is taken moves to the next attempt, at most 32 times.
Published generation ports never drift to match a backend's accidental bind.
Silo never kills a non-silo listener or treats its response as readiness.

REQ-PORT-001: on macOS, where the Docker engine runs in a virtual machine and
may publish a taken port without an error, `up` and `ci` check the generation's
ports once before hooks, cluster or Tilt. One socket listing covers all ports.
A listener is explained by a running container of the project that publishes its
port or uses host networking; containers are inspected again before anything is
reported. Each unexplained listener gives one warning on stderr. The start
continues and its exit status does not change. Every port that such a container
may hold, at either inspection, is in `unchecked`, whether or not anything
listens on it, and gives no warning: another program there would go unnoticed.
`complete` says only that the check finished. The whole check has 2 s; a failure
or timeout gives `complete: false` and empty lists. Once the check has returned,
JSON results and errors carry `portCheck`, except that an interrupted `ci` keeps
its fixed response. The field is absent when `up` finds its stack already live,
which does not check, and when an interrupt ends `up` during the check. An
interrupt stops the listing or inspection. Checks: `src/backends/port_listeners.test.ts`,
`src/utils/exec.test.ts`, and `src/commands/ci.test.ts`, listener warning case.

REQ-ROOT-001: a project is the real path of its folder. Symbolic links and, on
macOS, other capital letters lead to the same project. A moved or copied folder
is a new project; the old record stays listed until it is released. Disk and
folder numbers play no part, so a remount or a restored backup changes nothing.
Up to silo 1.4 the store identified a project by those numbers. The first
command that writes converts such a project in one transaction: its
`physical_root` becomes `path:<digest>`, which silo 1.4 refuses, its files are
recorded by path, and its `sinks` and `file-target` claims go. Store formats 3
and 4 stay. Checks: `src/core/lease_store.test.ts`, moved folder, aliases and
silo 1.4 cases, and `src/commands/ci.test.ts`, silo 1.4 cases.

## Lifecycle authority

A project-wide operation token fences every env/up/ci/down operation, hooks,
backend commands and deferred callbacks. Live or uncertain operation owners
return `BUSY`; only process absence (`ESRCH`) lets the next command, of any
kind, take over. Every mutation
requires project ID, generation and operation token. No TTL or force takeover
exists. Separate roots/names are required for parallel stacks.

Each mutating command receives a durable planned launch, then a real
Janitor-supervised executor group. The executor reports its actual group,
Silo commits the grant, and only then opens the execution gate. Grant failure
or EOF before grant executes nothing. Janitor uses `--pgroup-only`, never
process-tree discovery, except for `silo run`: its supervisor also ends the
executor's descendants that left the group (`setsid`), which a deadline must
not leave running. Janitor targets only processes whose parent chain it proves
leads to the executor when the stop begins, each re-verified by start identity
before it is signalled, so no unrelated or reused process is reached; a process
already reparented away from that chain before the stop (double fork plus
`setsid`) escapes.

REQ-LAUNCH-004: a later command recognizes a launch's processes before it
signals them. The supervisor and the executor carry the launch ID, a random
UUID, in their command line. A recorded number whose process does not carry it
belongs to another program: that launch has ended, and nothing is signalled. A
group that outlived its leader is the launch's own only when the computer has
not restarted since (the boot ID is recorded with the launch); the kernel gives
no new process the number of a group that still has members. For a launch of
silo 1.4 the recorded start time of its supervisor takes the place of the boot
ID. When the system does not answer, silo sends no signal, names the group and
keeps the record. Silo asks a living supervisor to stop its group.
When the supervisor is gone, silo sends SIGTERM to the group, then SIGKILL.
Checks: `src/core/launch_processes.test.ts` and `src/commands/cleanup.test.ts`,
`kill -9` cases.

REQ-LAUNCH-002: launch handshake and supervisor identity observations share
`LAUNCH_START_TIMEOUT_MS` (30 s), capped at the finite command's run budget.
The executor's group-leader check uses the same maximum. Its grant wait is
`EXECUTOR_GRANT_TIMEOUT_MS` (45 s): the observation maximum plus the store's
5 s busy timeout and 10 s checkpoint/scheduling margin. Checkpoint fsync and
OS stalls beyond that window remain unknown outcomes, never launch success.
The existing execution timeout starts after grant. Identity inspection outside
startup allows 30 s per recorded supervisor. Checks: `owned_command.test.ts`,
delayed-ps, startup-expiry and non-leader cases.

REQ-LAUNCH-003: a stop (SIGINT, SIGTERM or SIGHUP) that reaches a waiting
executor before its grant prevents the start: the executor exits 77 and the
command never runs. This holds for every executor that has reported its group
and was not itself suspended. Before that report a stop may end the executor
by the signal; nothing has started then either. One known case is not covered. On
Linux, if the executor was suspended with SIGSTOP and is continued while a stop
is waiting, the command may still start: the kernel can hand the stop to a
helper thread of the runtime, and the executor's last check can run before that
thread has passed it on. Silo never suspends an executor. A command started
this way did not exist when the stop was sent, so it never gets that signal.
It runs until it finishes or, when Janitor is stopping the group, until
Janitor's SIGKILL after the grace period. A stop that arrives after the
executor's last check does not prevent the start. Check:
`owned_command.test.ts`, stop delivered before its valid grant.

The gated executor appends an immutable completion fact (started, exit status,
project/generation/launch/group) to the existing canonical store. It cannot
allocate, delete resources or change lifecycle state. The operation owner
folds that fact into its journal. Injected-store tests use a parent completion
path that grants no access to the real account store. This lets owner-crash
recovery distinguish a completed tool from an unresolved remote request.
A lost completion leaves the exit code unknown. Janitor already signals the whole group;
the executor does not forward a second signal to Tilt.

The owner treats a command as finished once its supervisor exits or the
executor's completion fact is in the store, whichever comes first. Supervisor
exit and EOF on the inherited pipes then get one stop window (Janitor grace plus
5 s). After it, the owner signals only that launch's own supervisor handle and
abandons the pipes, keeping the output read so far, and only while Bun has not
yet recorded the supervisor's exit. A Janitor that misses its child's exit (0.3.1
on macOS could) waits until its owner dies, and a descendant that leaves the group
can hold the pipes open; neither holds a finished command to its timeout. Polls
for the fact back off to 1 s and stay keyed by project, generation and launch.
The watch outlives the operation that started the launch: interactive `up`
releases that operation while Tilt runs. A poll uses an existing store
connection only when it is the process's sole open connection to that store.
With none open, it opens, selects through and closes one connection that refuses writes
synchronously. With two or more open, it opens nothing, changes no timeout and
yields no fact. The poll does not wait on a lock. A failed or locked read yields
no fact for that poll; the poll does not end or signal the command. The fact is
never the sole evidence of the result; the operation owner imports it durably
afterward.

`env` reserves and exports without starting tools. `up` supervises foreground
Tilt; a matching live `up` is idempotent. `ci` uses the same allocation and
launch paths with `CI=true` and supervised Tilt CI. All three apply a changed name, profile or
config to a project that is `reserved` or `stopped`, and refuse it in every
other state. `--force` also chooses all ports again and drops the stored profile.

REQ-ENV-001: `env`, `up`, `ci`, `check` and `down` remove `COMPOSE_*`, `K3D_*`,
`SILO_PROFILE` and `TILT_PORT` from silo's own environment before anything else, and the gated
executor of the npm package loads no `.env` file, so no hook, Tilt or k3d process can inherit them; silo then sets the project's own values.
A record that cannot be read does not stop the command here. One warning on stderr names those whose value the project's record did not
produce, never a value. Everything else passes through. `KUBECONFIG` passes when
the project has no k3d cluster. `DOCKER_HOST` and `DOCKER_CONTEXT` choose the
engine for a first start. `silo run` passes its caller's environment on.
Check: `src/commands/isolation.test.ts`.

REQ-CONFIG-001: whether a request changes the project is decided by what the
config means: the parsed settings after the profile, the name, the profile and
the folder of the default kubeconfig. Text, key order, other profiles and
`[slots]` do not count. The stored `fingerprint` belongs to the store's format
and decides nothing. A change settles the ports whose setting stayed the same
first, with their old numbers while these are free; the others choose after them. A changed path of a
generated file needs `down --clean` first.
Check: `src/commands/isolation.test.ts`, `src/core/ports.test.ts`.

REQ-STATE-001: the project's state is not stored. It follows from recorded facts
(the last start and cleanup, and whether each ended), the recorded launches and
the processes that live now. Docker is not asked, so `status` works without it.
The first row that applies decides:

| Fact                                                         | `phase`            |
| ------------------------------------------------------------ | ------------------ |
| A launch's process lives                                     | `running`          |
| A launch ended without a recorded result, or nobody can tell | `cleanup-required` |
| The last start or cleanup did not end                        | `cleanup-required` |
| Something was started, and no cleanup removed all of it      | `retained`         |
| The last cleanup removed everything                          | `stopped`          |
| Nothing was ever started                                     | `reserved`         |

`up` and `ci` start from `reserved`, `stopped` and `retained`. `down` works from
every state, and `check` from every state but a live `up`. Check: `src/core/lifecycle.test.ts`.

REQ-CLI-001: SIGINT/SIGTERM/SIGHUP during public `up`, `ci` or `down`, including setup and final
status collection, exits 130/143/129 respectively and names status/down recovery. SIGHUP is
what closing the terminal sends. With
`--json`, it emits one schemaVersion-1 `INTERRUPTED` error with top-level
`signal` and exits 130/143/129 respectively. Output is committed once; ordinary
results/errors use the same writer. A signal after final JSON emission starts
does not overwrite that result or its exit status. Cancellation adds no signal or deletion
authority: one operation signal owner spans every `up` phase; owned commands
drain within the existing stop deadline, while `ci` uses Janitor's parent watcher.
Cancelled probes preserve uncertainty and claims instead of reporting an engine
failure; `down` recovers retained ownership. Check: `src/commands/ci.test.ts`.
Normal JSON output awaits stream backpressure with a 30 s flush deadline;
failure closes that output stream and exits nonzero, without a second object.
After emission starts, signals preserve the selected result while it flushes.
The CI interrupt handler synchronously emits its fixed small first value before
exit. Up/down unwind their cancelled work before emitting the error.
Check: large-result pipe case in `src/commands/ci.test.ts`.

REQ-CHECK-001: `check` is a cleanup, a start as `ci` makes it, the caller's
command and a cleanup, all in one operation, so a second start is refused with
`BUSY` before it changes anything. A `tilt-up` whose processes live, or may,
refuses with `ALREADY_RUNNING`. That is read before the operation is taken,
because taking it converts a project of silo 1.4, and again after.

- The command runs inside the start, under the same supervision as a hook. A crash
  while it runs therefore leaves `cleanup-required`. Its exit code is a result, not
  an error, and becomes silo's.
- The first interrupt ends the start or the command. The last cleanup has a scope
  of its own, which that interrupt does not reach. An interrupt a second or more
  after the first ends silo at once; one that follows sooner is the same one,
  passed on by a shell.
- Both cleanups remove what `down` removes. A k3d cluster whose creation or
  deletion did not finish goes too, because no start can use it. A whole one stays
  without `--delete-cluster`.
- A failed first cleanup ends the check with nothing started. A failed last one is a
  warning.

Check: `src/commands/check.test.ts` and the part `check` of the allocation rehearsal.

REQ-CLEANUP-001: cleanup removes what is the project's own and nothing else. An
object in Docker is the project's own when it has

- the label `io.silo.project` with the project's ID;
- the label `com.docker.compose.project` with the Compose name that silo gave
  the project; or
- the label `k3d.cluster` with the cluster name that silo gave the project.

An object with a `k3d.cluster` label belongs to that cluster alone. A name
without a label is never enough. A volume is never the project's own, whatever
its labels, because volumes hold people's data. The one exception is k3d's image
cache, which needs both silo's label and the cluster's cache name. Decision
(Allen, 2026-12-29): both silo's label and Compose's count; this replaces the
recorded Docker IDs of 2026-11-05. Accepted risk: a plain `docker compose` that
somebody later starts elsewhere under the same hand-picked name counts as the
project's. Check: `src/backends/ownership.test.ts`.

REQ-CLEANUP-002: before a project's first start, nothing with its names or
labels may exist; otherwise `NAME_CONFLICT` names the object. So whatever
carries them later came from the project. Named volumes are the exception,
because every cleanup keeps them. A volume that Compose made under the project's
name does not stop a start, also after `--clean`: the project finds its data
again, as with `docker compose`. After a cleanup without `--clean`, no volume
under the project's names stops the next start.
A project that never started owns nothing: its cleanup asks Docker nothing.
The same holds for a project of silo 1.4 that recorded no command and no object.

REQ-CLEANUP-003: `down` stops the project's processes, removes its containers
with their anonymous volumes, then its networks. The cluster, its image cache
and Kubernetes workloads stay unless `--delete-cluster` is given. `--clean` also
deletes the generated files and the record with its ports and names; it refuses
while the cluster stays and names `--delete-cluster`. Silo evaluates no
Tiltfile, runs no hooks and calls no `k3d cluster delete` or `docker compose
down`. Docker's own rules keep a volume that another container still uses.

REQ-CLEANUP-004: every step can be repeated. Objects are listed, removed by ID
and listed again; only the second listing tells what is gone, and only if the
engine is still the recorded one. A failure or a
crash leaves the state `cleanup-required` with the reason in `problem`, and the
same command finishes the work. An image cache that a container of somebody else
uses stays, with the record; the message names that container.

REQ-CLEANUP-005: a program that listens on one of the project's ports does not
hold back `--clean`; it gives the warning of REQ-PORT-001. Leftover anonymous
volumes, `volumes_from` and an interrupted CI export do not hold it back either
(Allen, 2026-12-29).

REQ-CLEANUP-006: `--clean --without-docker` and `release --without-docker` are
for a Docker engine that no longer exists. They stop processes, delete the files
and drop the record without asking Docker, and say so. Nothing in Docker is
removed.

Checks for these: `src/commands/cleanup.test.ts`, and with real Docker, Tilt and
k3d `scripts/allocation-rehearsal.ts`.

REQ-ROOT-002: successful `down --clean` removes the project record and released
history in the claim-release transaction. The next allocation gets a fresh
project ID. Generation-zero records left by older cleanups also get a fresh
ID when reused. Checks: `src/core/lease_store.test.ts`, retired root case,
and `src/commands/ci.test.ts`, recovery cases.

REQ-ROOT-003: `silo release <id>` cleans up one project whose folder is gone:
its processes, containers, networks, cluster, generated files such as a
kubeconfig in `~/.kube`, and record. It refuses when the folder exists.
`silo prune` does this for every such project, goes on after a failure, prints
each project, and exits 1 when one failed. Both run only when called: a folder
on a disk that is not connected looks the same as a deleted one. Prune also
deletes records that hold nothing. It never changes a project whose folder
exists. `silo status --list` lists allocated project IDs, roots and generations
read-only, including missing roots. Checks: `src/commands/cleanup.test.ts`,
prune and engine cases, and `src/commands/ci.test.ts`, missing-root case.

REQ-PORT-002: the listing of ports in use supports Linux and macOS. Linux validates
every nonempty row of all four `/proc/net/{tcp,udp,tcp6,udp6}` tables in silo's
network namespace: TCP state `0A` (LISTEN) and UDP state `07` (no peer) count on
any address, while connected and TIME-WAIT sockets do not. Missing IPv4 tables
refuse. Missing IPv6 tables are accepted only when both are absent and the
kernel IPv6 sysctl directory `/proc/sys/net/ipv6` is independently absent.
macOS uses `/usr/sbin/lsof`'s numeric, NUL-delimited TCP/UDP fields and sees the
sockets visible to the invoking account. A malformed or incomplete listing is an
error, never an empty one. Checks: `src/core/socket_listeners.test.ts` and
`src/core/ports.test.ts`, “readListeningPorts (integration)”.

## Slots

`silo run --slot <name> ... -- <command>` runs one command while it holds one
unit of each named slot. A slot not declared under `[slots.<name>]` in the
project config refuses with `SLOT_UNAVAILABLE` (exit 2) before any effect.

**Caps.** The owner decided (Allen, 2026-11-18, in conversation): "We forgot
to onboard the hosts. silo should handle this automatically for users
per-project, optionally per-host." This replaces the 2026-11-16 rule that caps
live only in the host file with no default and no per-project override
(design: `docs/design/host-onboarding/README.md`, approved 2026-11-18). A
project declares a default `cap` per slot, 1-64, either one number or a table
naming `macos` and/or `linux`. The optional `<account home>/.silo/host.toml`,
resolved like the store, may set an entry 0-64 per slot. Each grant
transaction resolves a slot's cap as: the host entry if present (0 turns the
slot off); otherwise, when the requesting run recorded its own default, the
smallest default recorded by it and every run holding or waiting for that
slot; otherwise none. Off and none
refuse with `SLOT_UNAVAILABLE` naming the source to change. Each queued run
records its project's default for this OS in its request; runs that recorded
none contribute nothing. No source yields an unbounded cap, and a typo'd
`--slot` still refuses. `status` reports each slot's cap with `capSource`
(`host`, `project` or null), `hostFile` and `projectCaps`, including the
current project's declared defaults; `cap` is 0 when the host turns the slot
off. An unreadable or invalid `silo.toml` becomes the slot section's problem
and never fails status. silo 1.2.0 rejects a host file with a 0 entry. Checks: `src/core/slot_store.test.ts`
(smallest default, host override, off/none), `src/core/config.test.ts` (cap
forms), `src/commands/run.test.ts` (no host file, override, per-OS, status).

Each
run holds one durable ticket; grants are first in, first out per slot and
all-or-none across slots in one `BEGIN IMMEDIATE` transaction. A waiting ticket
holds nothing; a contender may drop the ticket of a waiter proved absent by the
rule below. Each waiting pass may also release, under the same proof, up to
eight rows of slots it does not request whose waiter no longer answers a null
signal, so a crashed run of an unrequested slot cannot hold port blocks
indefinitely. Caps are re-read for every grant attempt. Legacy-registry state
refuses a run only when a requested slot declares `ports` (owner decision
2026-11-16). Slot port blocks share the `host-port` claim domain with generation
claims and follow the ephemeral-range rule. `run` takes no project operation
token, generation or Docker engine; `on-acquire` steps and the command run in
one Janitor-supervised executor group. Checks: `src/commands/run.test.ts`,
`src/core/slot_store.test.ts`.

**Runs without slots and deadlines.** `silo run [--slot <name>]... [--wait
<dur>] [--timeout <dur>] [--kill-after <dur>] [--json] -- <command>` accepts
zero slots: the command alone runs in one Janitor-supervised executor group in
the config's directory (the current directory by default). Such a run reads no
`silo.toml` or host file, opens no store, checks no legacy state and makes no
Docker call; its status reaches silo only through the supervisor's exit, and
`--wait` refuses with `INVALID_ARGUMENT`. `--timeout` bounds the run from its
grant (every `on-acquire` step and the command), never the wait, which `--wait`
bounds. Durations use `--wait`'s parser; `--timeout` is 1 s to 7 days and
`--kill-after` 1 s to 10 minutes, and a value outside its bounds refuses with
`INVALID_ARGUMENT` before any effect. `--kill-after` sets Janitor's grace
between SIGTERM and SIGKILL for every stop of the group, deadline, interrupt,
or the drain of members left after the command exits, and defaults to the
5-second drain grace; the windows silo waits for a stop scale with it.

A run ends at the first of four events: its supervisor exits, its executor
exits (seen from the completion fact, from ESRCH, or from an unreaped
executor's changed start identity, so a stalled supervisor cannot hold the run
open), its deadline passes, or silo receives SIGINT or SIGTERM. A deadline is a timeout only when
it finds the command still running (no completion fact recorded and the
executor still the recorded process); otherwise the command's own exit decides.
The deadline and an interrupt share one stop: silo sends SIGTERM to its
supervisor, which ends the group and the descendants it proves (see the `run`
exception under Lifecycle authority) with SIGTERM, then SIGKILL after the
grace. Every wait after the first event is bounded; a wait that runs out
SIGKILLs the supervisor through silo's own handle and counts it as lost, and
none of these waits is cut short by a later signal.

The group is **proved gone** only when the supervisor exited on its own
(not by a signal) and the executor group then has no member. Only a group
proved gone yields a result (the command's status, or 124 with
`run.timedOut: true`), an `INTERRUPTED` error (130/143) saying the group was
stopped, or the release of held units. Every other end fails with
`RUN_STOP_INCOMPLETE` (exit 1), names its `cause` (`exited`, `timed-out`,
`interrupted`) and `reason`, and leaves held units held until a later run
proves the group gone under the slot-claim rule:

- `supervisor-lost`: the supervisor was killed or did not drain in its window.
  silo then signals the recorded group itself (SIGTERM, the grace, SIGKILL) and
  the group has no member, but descendants that left it with `setsid` cannot be
  proved gone without the supervisor's snapshot.
- `leader-exited`: the supervisor was lost and the executor had already exited.
  silo signals the group only while the executor is still the recorded process,
  whose life keeps the group ID from naming another group; with the executor
  gone it sends no signal.
- `liveness-unknown`: repeated, bounded reads could not tell whether the
  executor still runs. Every `ps` read silo makes while supervising runs in its
  own process group, so a signal to silo's group cannot end one; a failed or
  signalled read is unknown, never absent.
- `group-survived-kill`: the group still has members after SIGKILL.
- `group-outlived-supervisor`: the supervisor exited but the group still has
  members.

Once one event has started the stop, a later SIGINT or SIGTERM does not change
the outcome. Without `--json`, a command that itself exits 124, 130 or 143 is
indistinguishable by status from a timeout or an interrupt.

`silo run` stays in its caller's process group, so a terminal's Ctrl-C or a
signal to the caller's group reaches it; only the command's group is new.
SIGINT or SIGTERM to silo stops the group by the stop above and exits 130 or
143 once the group is proved gone. SIGHUP is not handled: silo exits by the signal, Janitor's watch of
silo drains the group, and held units are released by the next contending run.
Checks: `src/commands/run.test.ts`.

**Slot claims.** A slot unit is claimed by one run's launch record and held
while that run's supervised process group may exist. It is released by the
run when its group is terminal, or by any later `silo run` contending for
that slot once the holder's recorded supervisor is proved absent (`ESRCH`,
or a start identity that differs from the recorded one) and its executor
group has no member. Uncertain liveness keeps the claim. No expiry, TTL or
force takeover exists. This is the only claim kind another process may
release; "Inspections never expire, release, repair or garbage-collect peer
state" continues to hold for every other domain, and `status` stays
read-only for slots too.

## File authority

Output and custom kubeconfig paths use literal ASCII project-relative
components (`A-Z a-z 0-9 _ - . /`), with no empty, `.` or `..` components.
Absolute paths, interpolation, expansion, backslashes and separators refuse.
The default kubeconfig alone may be outside the root at the invoking HOME's
`.kube/<cluster>`. Parent symlinks refuse.

REQ-FILE-001: the env file, `.silo.lock` and the kubeconfig are disposable.
Each command that needs them writes them again when they are missing or changed:
temporary file, fsync, rename. A hand edit is lost. Silo recognizes its files by
content: the first line of the env file, the project fields of the lock, and an
entry named `silo` under `extensions` in the kubeconfig, which `kubectl` keeps
when it rewrites the file. Any other file, folder or symbolic link at such a
path belongs to somebody else. Silo refuses to write there with `PATH_CONFLICT`,
and cleanup leaves it in place with a warning. A kubeconfig that silo 1.4 wrote
has no mark; its recorded hash counts instead. Until the project has its own
cluster, a kubeconfig at its path came with a copied folder and is deleted,
because it opens the original's cluster.

REQ-FILE-002: each path has one writer. The files of one project have separate
paths, and a path that another project records is refused, compared by folder
and by file name without letter case. A deleted project keeps its paths until
it is released. Git and control paths and legacy registry trees cannot be
export destinations. Changing or dropping a path while its file exists needs
`down --clean` first. Cleanup uses the recorded path, never a newly edited
config.

REQ-FILE-003: CI exports append to the runner's file once and are not recorded.
Checks: `src/core/lease_store.test.ts`, generated files, CI export and
"claimed by another project" cases.

`.silo.lock` version 2 carries project ID and generation. It and the env file
are for consumers and grant no ownership. Missing files do not
release claims. `status --json` is read-only and does not initialize a store.
It exposes ownership, launches, completion facts and problems. `resources` and
`sinks` are always empty; Docker holds that knowledge.
REQ-STATUS-002: `project` remains the stored inspection. Separate `launchStatus`
entries carry `launchId`, `state`, `groupsAbsent`, and `completion`. States are
`unconfirmed` (no recorded groups), `completed` (a recorded exit code or a
matching durable completion), `terminated` (ended without a known result), and
`live-or-unknown`.
Completion provenance matches project, generation, launch, leader and group.
Status refuses a mismatched fact with `COMPLETION_PROVENANCE_MISMATCH`.
`groupsAbsent` is a fresh observation. `operationOwnerAbsent` requires ESRCH for
the recorded operation PID; the next command takes over, so it does not ask for
cleanup. `cleanupRequired` is true for the phase `cleanup-required`. No observation changes
rows, claims or files. Checks: `src/commands/status.test.ts` and
`src/commands/ci.test.ts`. At the 1024-launch limit, launches that ended are
compacted with their completion facts.
Process liveness is not application readiness; operators use the Tilt API for
resource health with the allocated `TILT_PORT`.

## Docker and k3d

Silo records a local Unix Docker endpoint and engine ID and checks both before
it starts or removes anything. A remote engine refuses with
`ENGINE_UNAVAILABLE`, another engine at the address with `ENGINE_CHANGED`. A
project that never started accepts the new engine. Listings ask for the labels
of every container, network and volume; a failed or malformed listing is an
error, never an empty one.

REQ-K3D-001: silo creates the cluster's network and image cache with its label,
then the cluster. `k3dClusterCreated` records that this finished. The next start
uses the same cluster only if that is recorded and its server container exists;
otherwise it refuses and names `down --delete-cluster`. k3d's tools and registry
containers have no silo label, but do have `k3d.cluster`.

REQ-PORT-003: a container of the project that publishes a host port that
`silo.toml` does not declare fails the start with `PORT_BIND_CONFLICT`. It never
holds back cleanup.

REQ-STORE-001: unsupported stores refuse before any change; supported stores
remain recoverable after interrupted SQLite transactions. No automatic schema
migration or reset is performed beyond the additive format-3 to format-4 slot
tables at the first slot run (`src/core/slot_store.test.ts`). The first writing
command converts a project of silo 1.4 (REQ-ROOT-001): its snapshot, launches
and files keep their meaning, and its recorded Docker objects are dropped.
Check: `src/core/lease_store.test.ts` and `src/commands/cleanup.test.ts`, silo
1.4 cases.

Trusted hooks/Tiltfiles must consume generated identities and ports. In
particular Tilt requires explicit `docker_compose(project_name=...)`; its
directory-name default ignores the environment's Compose project name.
The example passes the generated value. Silo cannot sandbox what a hook or a
Tiltfile does. What it starts without one of the project's labels, silo does not
know and does not remove.

Silo owns k3d network, API port, registry creation, runtime labels and kubeconfig
control flags. User mappings must publish declared allocated ports. An
automatic `K3D_API_PORT` claim is added when omitted. No backend inspection can
renumber snapshots.

## Breaking host cutover

Before a host's first new allocation, announce cutover, upgrade or retire
every permitted old invocation and wait until every old operation is terminal.
This operational precondition includes an old command paused before publishing
its JSON reservation. Silo does not scan or kill old processes automatically.
Each project owner stops its old ephemeral environment, then recreates it.
No migrate command, import or recreate helper exists.

Before any store/file/directory/tool effect, `env`, `up`, `ci`, `check`, `down` and
`status` inspect every `*.json` entry in the explicit
`SILO_PORT_REGISTRY_DIR`, OS account home's `.silo/instances` and invoking
HOME's `.silo/instances`, plus a legacy lock in the selected root. Malformed,
stale and lock-only entries block. A version-2 project/generation marker is
recognized. The check lists findings read-only, performs no attribution and
prints no generated delete commands. `LEGACY_STATE` exits nonzero with
`changed:false`; status also reports `legacy:true`. Each registry entry with a
recorded root is classified, read-only, by whether its own 0.x `down` can
remove it (0.x removes `sha256(realpath(root)).json`): `reachable`, `moved`
(the root now resolves to a path whose hash is not the file name, with
`resolvedRoot`), or `root-missing`. The listing prints the step that clears
each class: the project's own 0.x `down` for reachable entries, removal by the
operator for the others after checking the listed ports and PIDs (owner
decision 2026-11-18, "Classify only": no deletion helper and no 0.x release).
Checks: `src/core/legacy_check.test.ts`.

Old clients started after cutover are outside the guarantee. They cannot read
or mutate SQLite claims, but may take lock-only ports, change files or create
same-name backend resources. Later visible JSON state causes `LEGACY_STATE`;
other conflicts retain ownership. Pre-registry peers without reachable state,
other accounts and other hosts are covered only by the upgrade/retire list.
The cutover does not assert that all old Docker objects are gone: collisions
refuse; non-colliding peer resources remain untouched.

## Configuration and distribution

The supported runtime is Bun 1.4.5 or later, with the tests run on 1.4.5 and on
the Bun that builds silo (`mise.toml`), and Janitor 0.3.4 with process-group-only supervision. The package distributes
`dist/cli.js`, built with `bun build --target=bun`, plus bundled docs, skill
and Tilt extension. The same built entrypoint executes gated children.

**Bundled Janitor.** silo ships the Janitor release pinned in
`src/core/janitor_release.ts` (0.3.4; macOS arm64/x86_64, Linux
aarch64/x86_64) as Bun file assets, beside `dist/cli.js` and inside standalone
executables, and never resolves `janitor` from `PATH`. Owner decision, Allen,
2026-11-20: "lets build that into silo then rather than requriing another
CLI" ([design](docs/design/bundled-janitor/README.md)). Before its first launch
for an account, silo checks the host binary's SHA-256 against the pin and
copies it to `<account home>/.silo/janitor/<version>-<digest prefix>/janitor`
(mode 0755, by rename); later launches reuse that file. A digest mismatch, an
unsupported platform or a failed copy refuses with `LAUNCH_FAILED` before any
effect. `SILO_JANITOR=<path>` substitutes another binary for one invocation.
`bun install` in a checkout runs `scripts/fetch-janitor.ts` (`prepare`), which
fetches the release archives and checks the archive and binary digests.
Checks: `src/core/janitor.test.ts`, `src/core/owned_command.test.ts`.
REQ-DOC-001: every listed documentation topic embeds its Markdown source as
text in JavaScript and standalone builds, without runtime source-tree paths.
Check: `src/commands/doc.test.ts`, public distribution topic tests.

Config remains TOML version 1. Profiles select flag > stored
profile > base, merge maps and replace arrays unless explicitly appended.
Interpolation phases remain identity, hosts, ports, URLs, k3d args. The
reference in `docs/silo-toml.md` defines fields. `docs/commands.md` defines
commands; the other bundled topics define their respective product surfaces.

## Acceptance and release gates

The breaking release is 1.0.0. Release requires matching specialist review
and native Linux/macOS rehearsals. No release or actual host-wide
cutover is implied by a feature branch. The approved basis is plan r3 §§1–3,
plan r5 and the owner's explicit stop/recreate and cutover-precondition
choices. The implementation does not authorize stopping existing projects.

Native tests cover unique atomic claims, own-only cleanup, operation fencing,
path alias/escape/replacement, interrupted exports, legacy detection and launch
gating. The portable rehearsal drives the built CLI against native Tilt,
Docker/k3d, squatters, owner crashes and pinned old clients in a disposable
account. Both OS records must include the head/artifact digest, versions,
filesystem behavior, scenarios and gaps.
macOS requires native case-sensitive and case-insensitive filesystem runs,
including normalization aliases. Component tests, a Linux pass and guest
feedback do not substitute for those gates.
