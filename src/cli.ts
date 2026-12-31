#!/usr/bin/env bun
import { parseArgs } from 'util'
import path from 'node:path'
import { writeFileSync } from 'node:fs'
import { withTimeout } from './utils/timeout'
import { SiloError } from './utils/errors'
import type { PortCheck } from './backends/port_listeners'
import { logger, setVerbose, setStructuredOutput } from './utils/logger'
import { assertNoLegacyState } from './core/legacy_check'
import { DOC_TOPICS } from './commands/doc-topics'
import { VERSION } from './version'
import { colors, isInteractive } from './utils/colors'
import {
  INTERRUPT_EXIT_CODES,
  LIFECYCLE_INTERRUPTS,
  OperationInterrupts,
  RUN_INTERRUPTS,
  interruption,
  isInterruptSignal,
  type InterruptSignal,
} from './utils/interrupt'

const VERSION_SILO = `      __               ____  _ _
     /  \\             / ___|| (_) ___
    /____\\            \\___ \\| | |/ _ \\
    | [] |             ___) | | | (_) |
    |    |            |____/|_|_|\\___/
    |    |
    |____|`
const VERSION_GROUND = `~~~~|____|~~~~~`

const GLOBAL_HELP = `silo <command> [options]

Commands:
  help [command]  Show help (global or per-command)
  init            Create silo.toml starter config
  doc [topic]     Show bundled docs (e.g., config)
  up [name]       Start environment (creates k3d if needed, starts Tilt)
  down            Stop environment (stops Tilt, keeps k3d by default)
  prune           Clean up every project whose folder is gone
  release <id>    Clean up one project whose folder is gone
  status          Show current instance state
  env [name]      Generate env file only, don't start anything
  ci [name]       Run Tilt in CI mode (tilt ci) after env + k3d setup
  check [name]    Start the stack, run a command, remove the stack
  run             Run a supervised command, with optional host slots and deadline
  profiles        List available profiles from silo.toml
  version         Print silo version

Arguments:
  [name]          Instance name (e.g., main, feature-x, dev)
                  If omitted: reuses the stored allocation name
                  New root: the folder's name + characters derived from its path

Global Options:
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
  --json          Structured status, results and errors (schemaVersion: 1)

Help:
  silo help <command>
  silo <command> --help

Command Options:
  up:
    -f, --force      Choose all ports again and drop the profile used last
    -p, --profile    Use named profile (default: the one used last)

  down:
    --delete-cluster   Delete k3d cluster (default: keep for faster iteration)
    --clean            Also delete the generated files and free the ports and names
    --without-docker   With --clean, when that Docker engine no longer exists

  env:
    -f, --force      Choose all ports again and drop the profile used last
    -p, --profile    Use named profile for env generation
    --export-ci      Export env vars to $GITHUB_ENV (auto in CI)

  ci:
    -f, --force      Choose all ports again and drop the profile used last
    -p, --profile    Use named profile for env generation
    --timeout        Passed through to tilt ci --timeout
    --export-ci      Export env vars to $GITHUB_ENV (auto in CI)
    --              Pass remaining args to tilt ci

  check:
    -p, --profile      Use named profile (default: the one used last)
    --delete-cluster   Also delete the k3d cluster (default: keep for faster iteration)
    --                 The command to run

  run:
    --slot <name>       Hold one unit of this slot (repeatable; all granted together)
    --wait <dur>        Give up after this long waiting (e.g. 30s, 5m); default waits
    --timeout <dur>     Stop the command's whole group this long after grant; exit 124
    --kill-after <dur>  Grace from SIGTERM to SIGKILL when stopping (default 5s)
    --                  The command to run
Before first allocation: announce host cutover, upgrade/retire all old clients,
and wait for every old operation to finish. Legacy state refuses read-only;
each owner stops/recreates its ephemeral projects. See silo doc troubleshooting.
`

const DOC_TOPIC_LINES = Object.entries(DOC_TOPICS)
  .map(([topic, entry]) => `  ${topic}  ${entry.description}`)
  .join('\n')

const COMMAND_HELP: Record<string, string> = {
  help: GLOBAL_HELP,
  init: `silo init [options]

Create a starter silo.toml in the current directory.

Global Options:
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  up: `silo up [name] [options]

Start environment (creates k3d if needed, starts Tilt).

If this project's Tilt is already running, up reports that instance and exits
0. Run down before starting with a changed config or --force. Parallel stacks
use separate folders and names.

A live instance prints the Tilt API port. pid-alive is not resource health;
use tilt get uiresources --port $TILT_PORT (see silo doc tilt).

Arguments:
  [name]          Instance name (e.g., main, feature-x, dev)

Options:
  -f, --force     Choose all ports again and drop the profile used last
  -p, --profile   Use named profile (default: the one used last)
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  down: `silo down [options]

Stop environment (stops Tilt, keeps k3d by default).

Stops the project's processes, then removes its containers, with their anonymous
volumes, and its networks. An object is the project's when it has silo's label
with this project's ID or Compose's label with this project's name. The k3d
cluster and its image cache stay unless --delete-cluster is passed. Named
volumes are never removed. After a failure or a crash, run the same command
again. Teardown hooks do not exist, and the Tiltfile is not read.

Options:
  --delete-cluster   Delete k3d cluster (default: keep for faster iteration)
  --clean            Also delete the generated files and free the ports and names
  --without-docker   With --clean, when that Docker engine no longer exists: drop
                     the files and the record without asking Docker
  -c, --config       Path to config file (default: silo.toml)
  -v, --verbose      Show verbose output
  -h, --help         Show help
`,
  status: `silo status [options]

Show the project's state, ports, names and commands. It changes nothing and
does not ask Docker. States: reserved, running, retained (containers or a
cluster may still be there), stopped, cleanup-required (run silo down). --json
prints schemaVersion 1.

Options:
  --list          List all allocated projects, including missing roots
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  prune: `silo prune [--json]

Clean up every project whose folder is gone: its processes, containers,
networks, k3d cluster, generated files, ports and names. Named volumes stay. It
goes on after a failure, prints each result, and exits 1 if one failed. A folder
on a disk that is not connected counts as gone.

Options:
  --json          Print the removed and failed projects as JSON
  -h, --help      Show help
`,
  release: `silo release <id> [--without-docker] [--json]

Clean up one project whose folder is gone, as silo prune does for all. Find the
ID with silo status --list. If the folder exists, run silo down there instead. A
folder on a disk that is not connected counts as gone: connect the disk first to
keep the project's ports and names.

Options:
  --without-docker   When that Docker engine no longer exists: drop the files and
                     the record without asking Docker
  --json          Print the released project's ID, root and generation as JSON
  -h, --help      Show help
`,
  env: `silo env [name] [options]

Generate env file only, don't start anything.

Does not start Tilt or k3d. Source the env file, or run silo up.
Claims ports, names and literal project-relative outputs atomically. Files
that silo did not generate refuse; they are never replaced or deleted.

Arguments:
  [name]          Instance name (e.g., main, feature-x, dev)

Options:
  -f, --force     Choose all ports again and drop the profile used last
  -p, --profile   Use named profile for env generation
  --export-ci     Export env vars to $GITHUB_ENV (auto in CI)
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  ci: `silo ci [name] [options] [-- <tilt args>]

Run Tilt in CI mode (tilt ci) after env + k3d setup.

Sets CI=true for Tilt so CI-gated resources run. See silo doc commands.

Arguments:
  [name]          Instance name (e.g., main, feature-x, dev)

Options:
  -f, --force     Choose all ports again and drop the profile used last
  -p, --profile   Use named profile for env generation
  --timeout       Passed through to tilt ci --timeout
  --export-ci     Export env vars to $GITHUB_ENV (auto in CI)
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  check: `silo check [name] [options] -- <command> [args...]

Start the project's stack as silo ci does, run the command in the project's
folder with the project's variables, and remove the stack when it ends, as silo
down does. Ports, names, named volumes and the k3d cluster stay.

First it removes what an earlier run left in this folder, a stack of silo ci
included. It refuses while silo up runs here (ALREADY_RUNNING) or another silo
command works here, such as the same check (BUSY). Two checks at once need a
folder with a silo.toml each.

An interrupt stops the command and then removes the stack. A second one ends silo
at once, and the next silo check here finishes the cleanup, as it does after a
crash.

The command's stdout stays its own; silo and Tilt write to stderr. The command
gets no stdin. In it, silo status and silo run work here, and other silo commands
answer BUSY.

Exit status: the command's, also if the stack could not be removed, which prints a
warning; 1 if the stack did not start; 130, 143 or 129 when interrupted.

Arguments:
  [name]             Instance name (e.g., main, feature-x, dev)

Options:
  -p, --profile      Use named profile (default: the one used last)
  --delete-cluster   Also delete the k3d cluster (default: keep for faster iteration)
  -c, --config       Path to config file (default: silo.toml)
  -v, --verbose      Show verbose output
  -h, --help         Show help
`,
  run: `silo run [--slot <name>]... [--wait <duration>] [--timeout <duration>] [--kill-after <duration>] [--json] -- <command> [args...]

Run a command in one supervised process group, optionally holding host slots
and under a deadline.

Slots are declared in silo.toml ([slots.<name>]: cap, env, on-acquire, ports).
cap is the project's default, one number or { macos = <n>, linux = <n> }. An
optional <account home>/.silo/host.toml ([slots] <name> = <cap>) overrides it
on one host; 0 turns the slot off. Without a host entry, the smallest default
among the projects queued for the slot applies. A slot with no cap from
either is unavailable (exit 2, SLOT_UNAVAILABLE).
Runs queue first in, first out; several slots are granted together or not
at all. Waiting holds nothing. On grant, each on-acquire step runs in the
project root with the slot env, then the command, in one supervised process
group. Units are released when that group ends, or by a later run once the
holder is proved gone. run takes no project lock and needs no Docker.

Without --slot, run reads no silo.toml and opens no store: the command runs
in the config's directory (the current one by default) under supervision.

--timeout bounds the run from its grant (on-acquire and the command), not the
wait: at the deadline the whole group gets SIGTERM, then SIGKILL after the
--kill-after grace, descendants that left it with setsid included; slots are
released, and run exits 124 (--json: run.timedOut is true). A command that
exits first keeps its status. If the group cannot be proved gone, run fails
with RUN_STOP_INCOMPLETE. SIGINT/SIGTERM to silo stop the group the same way.

Exit status: the command's; 124 when --timeout stopped it; 2 SLOT_UNAVAILABLE;
75 SLOT_WAIT_TIMEOUT; an on-acquire step's own status with SLOT_ACQUIRE_FAILED;
130/143 when interrupted. With --json, the command's stdout goes to stderr and
stdout carries one schemaVersion-1 result.

Options:
  --slot <name>       Slot to hold (repeatable)
  --wait <dur>        Bound the wait for slots: 500ms, 30s, 5m, 2h; a bare number is seconds
  --timeout <dur>     Bound the run from grant, 1s to 7 days
  --kill-after <dur>  Grace between SIGTERM and SIGKILL on any stop, 1s to 10m (default 5s)
  --json              Print one JSON result or error on stdout
  -c, --config        Path to config file (default: silo.toml)
  -v, --verbose       Show verbose output
  -h, --help          Show help
`,
  profiles: `silo profiles [options]

List available profiles from silo.toml.

Options:
  -c, --config    Path to config file (default: silo.toml)
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  doc: `silo doc [topic]

Print bundled documentation.

Topics:
${DOC_TOPIC_LINES}

Options:
  --list          Print topic keys (one per line)
  --json          Print topics as JSON
  -v, --verbose   Show verbose output
  -h, --help      Show help
`,
  version: `silo version

Print the current silo version.
`,
}

const parsePackageVersion = (value: unknown): string => {
  if (!value || typeof value !== 'object') {
    throw new SiloError('Invalid package.json contents', 'VERSION_NOT_FOUND')
  }
  const record = value as Record<string, unknown>
  const version = record.version
  if (typeof version !== 'string' || version.length === 0) {
    throw new SiloError('package.json version not found', 'VERSION_NOT_FOUND')
  }
  return version
}

const getVersion = async (): Promise<string> => {
  if (VERSION && VERSION.length > 0) {
    return VERSION
  }
  const packageJsonUrl = new URL('../package.json', import.meta.url)
  const file = Bun.file(packageJsonUrl)
  if (!(await file.exists())) {
    throw new SiloError('package.json not found', 'VERSION_NOT_FOUND')
  }
  try {
    const data = await file.json()
    return parsePackageVersion(data)
  } catch (error) {
    if (error instanceof SiloError) {
      throw error
    }
    throw new SiloError('Failed to read package.json', 'VERSION_NOT_FOUND')
  }
}

const printHelpFor = (command?: string): void => {
  if (!command) {
    console.log(GLOBAL_HELP)
    return
  }
  const helpText = COMMAND_HELP[command]
  if (helpText) {
    console.log(helpText)
    return
  }
  console.log(GLOBAL_HELP)
}

const printHelp = (): void => {
  console.log(`${GLOBAL_HELP}
Examples:
  silo help up                  # Show subcommand help
  silo init                     # Create silo.toml in current directory
  silo up dev                   # Start instance 'dev'
  silo up                       # Reuse last instance name
  silo env feature-x            # Generate env only
  silo ci e2e --timeout 300s    # Run tilt ci with silo env + k3d
  silo check -- bun test e2e    # Start the stack, test, remove the stack
  silo down                     # Stop Tilt (keep k3d)
  silo down --delete-cluster    # Stop Tilt and delete k3d
  silo status                   # Show what's running
  silo profiles                 # List available profiles
  silo run --slot ios-simulator -- ./e2e.sh   # Run while holding a slot
  silo version                  # Print silo version
`)
}

let jsonOutput = Bun.argv.includes('--json')
let jsonResultStarted = false
let settleInterrupts = () => {}
let portCheck: PortCheck | undefined
let operationInterrupts: OperationInterrupts | undefined
const JSON_OUTPUT_TIMEOUT_MS = 30_000
type JsonEmission =
  { kind: 'result'; value: unknown } | { kind: 'interrupt'; signal: InterruptSignal }

const errorResult = (error: unknown) => ({
  schemaVersion: 1,
  code: error instanceof SiloError ? error.code : 'SILO_ERROR',
  message: error instanceof Error ? error.message : 'Unknown error',
  ...(error instanceof SiloError ? error.details : {}),
})

const exitWithDiagnostic = (
  message: string,
  exitCode: 1 | (typeof INTERRUPT_EXIT_CODES)[InterruptSignal],
): never => {
  // A stopped diagnostic reader must not hold the exiting CLI open.
  try {
    process.stderr.write(`silo error: ${message}\n`)
  } finally {
    process.exit(exitCode)
  }
}

const writeJsonResult = (emission: JsonEmission): Promise<void> | void => {
  if (jsonResultStarted) return
  const value =
    emission.kind === 'interrupt'
      ? errorResult(interruption('ci', emission.signal))
      : emission.value
  const payload = JSON.stringify(value) + '\n'
  jsonResultStarted = true
  if (emission.kind === 'interrupt') {
    // This fixed-size first JSON value fits in an empty pipe. Cancellation
    // must not let setup continue while waiting for an asynchronous flush.
    writeFileSync(1, payload)
    return
  }
  operationInterrupts?.answer()
  const written = new Promise<void>((resolve, reject) => {
    process.stdout.write(payload, (error) => (error ? reject(error) : resolve()))
  })
  return withTimeout(
    {
      result: written,
      cancel: () => {
        process.stdout.destroy()
      },
    },
    JSON_OUTPUT_TIMEOUT_MS,
    'JSON output',
  ).catch((error) => {
    // Bun can keep a native pipe write alive after the Writable is destroyed.
    // The CLI cannot recover a partly delivered result, so close with failure.
    exitWithDiagnostic(error instanceof Error ? error.message : 'JSON output failed', 1)
  })
}

/** Once silo has answered, a late signal ends it at once and leaves the answer's exit status alone. */
const endWithAnswer =
  (signals: readonly InterruptSignal[], removeHandlers: () => void) => (): void => {
    for (const signal of signals) process.on(signal, () => process.exit())
    removeHandlers()
  }

const handleCiInterrupts = (): (() => void) => {
  const interrupt = (signal: InterruptSignal) => {
    if (jsonResultStarted) return
    const exitCode = INTERRUPT_EXIT_CODES[signal]
    // Exiting leaves cleanup with Janitor's existing parent watcher. The
    // handler grants no new process signal or resource deletion authority.
    if (jsonOutput) {
      try {
        void writeJsonResult({ kind: 'interrupt', signal })
      } finally {
        process.exit(exitCode)
      }
    } else exitWithDiagnostic(interruption('ci', signal).message, exitCode)
  }
  const handlers = new Map(LIFECYCLE_INTERRUPTS.map((signal) => [signal, () => interrupt(signal)]))
  for (const [signal, handler] of handlers) process.on(signal, handler)
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

const printJsonResult = async (
  config: string,
  enabled: boolean,
  changed: boolean,
): Promise<void> => {
  if (!enabled) return
  const { readStatus } = await import('./commands/status')
  operationInterrupts?.signal.throwIfAborted()
  await writeJsonResult({
    kind: 'result',
    value: { ...readStatus(config, changed), ...(portCheck && { portCheck }) },
  })
}

const main = async (): Promise<void> => {
  const rawArgs = Bun.argv.slice(2)
  if (rawArgs[0] === '__silo_execute') {
    const { executorMain } = await import('./core/executor')
    await executorMain(rawArgs.slice(1))
    return
  }
  const passthroughIndex = rawArgs.indexOf('--')
  const passthroughArgs = passthroughIndex === -1 ? [] : rawArgs.slice(passthroughIndex + 1)
  const parsedArgs = passthroughIndex === -1 ? rawArgs : rawArgs.slice(0, passthroughIndex)

  const { values, positionals } = parseArgs({
    args: parsedArgs,
    options: {
      config: { type: 'string', short: 'c', default: 'silo.toml' },
      force: { type: 'boolean', short: 'f', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      verbose: { type: 'boolean', short: 'v', default: false },
      profile: { type: 'string', short: 'p' },
      list: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'delete-cluster': { type: 'boolean', default: false },
      clean: { type: 'boolean', default: false },
      'without-docker': { type: 'boolean', default: false },
      timeout: { type: 'string' },
      'export-ci': { type: 'boolean', default: false },
      slot: { type: 'string', multiple: true },
      wait: { type: 'string' },
      'kill-after': { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  })

  const [command, ...args] = positionals

  setVerbose(values.verbose)
  jsonOutput = values.json
  // What check runs has stdout to itself.
  setStructuredOutput(values.json || command === 'check')

  if (values.help) {
    printHelpFor(command)
    return
  }

  if (!command) {
    printHelp()
    return
  }

  if (command === 'help') {
    printHelpFor(args[0])
    return
  }

  if (command === 'ci') settleInterrupts = endWithAnswer(LIFECYCLE_INTERRUPTS, handleCiInterrupts())
  if (command === 'up' || command === 'down' || command === 'check' || command === 'run') {
    const signals = command === 'run' ? RUN_INTERRUPTS : LIFECYCLE_INTERRUPTS
    const interrupts = (operationInterrupts = new OperationInterrupts(command, signals))
    settleInterrupts = endWithAnswer(signals, () => interrupts.close())
  }

  if (values['without-docker'] && command !== 'down' && command !== 'release') {
    throw new SiloError(
      '--without-docker works only with down --clean and release.',
      'INVALID_ARGUMENT',
    )
  }

  const execute = async () => {
    if (['env', 'up', 'ci', 'check', 'down'].includes(command)) {
      const { dropShellSettings } = await import('./core/shell_settings')
      dropShellSettings(path.dirname(path.resolve(values.config)))
    }
    // run checks legacy state itself, and only when it would claim ports.
    if (['env', 'up', 'ci', 'check', 'down', 'status'].includes(command)) {
      await assertNoLegacyState(path.dirname(path.resolve(values.config)))
    }

    switch (command) {
      case 'init': {
        const mod = await import('./commands/init')
        await mod.init({ config: values.config })
        return
      }
      case 'doc': {
        const mod = await import('./commands/doc')
        await mod.doc({
          ...(args[0] !== undefined && { topic: args[0] }),
          ...(values.list && { list: values.list }),
          ...(values.json && { json: values.json }),
        })
        return
      }
      case 'up': {
        const mod = await import('./commands/up')
        const changed = await mod.up(args[0], {
          executorEntrypoint: import.meta.path,
          onPortCheck: (check) => {
            portCheck = check
          },
          config: values.config,
          force: values.force,
          profile: values.profile,
        })
        operationInterrupts?.throwIfAborted()
        await printJsonResult(values.config, values.json, changed)
        return
      }
      case 'down': {
        const mod = await import('./commands/down')
        const changed = await mod.down({
          executorEntrypoint: import.meta.path,
          config: values.config,
          'delete-cluster': values['delete-cluster'],
          clean: values.clean,
          'without-docker': values['without-docker'],
        })
        operationInterrupts?.throwIfAborted()
        await printJsonResult(values.config, values.json, changed)
        return
      }
      case 'prune': {
        if (args.length > 0 || passthroughIndex !== -1)
          throw new SiloError('Usage: silo prune [--json]', 'INVALID_ARGUMENT')
        const { prune } = await import('./commands/release')
        const { pruned, failed } = await prune()
        if (failed.length > 0) process.exitCode = 1
        if (values.json) {
          await writeJsonResult({
            kind: 'result',
            value: { schemaVersion: 1, changed: pruned.length > 0, pruned, failed },
          })
          return
        }
        if (pruned.length === 0 && failed.length === 0)
          logger.info('Every recorded project still has its folder.')
        for (const project of pruned) logger.info(`Removed ${project.projectId} ${project.root}`)
        for (const project of failed)
          logger.warn(`Kept ${project.projectId} ${project.root}: ${project.message}`)
        return
      }
      case 'release': {
        const [id] = args
        if (!id || args.length !== 1 || passthroughIndex !== -1)
          throw new SiloError(
            'Usage: silo release <id> [--without-docker] [--json]',
            'INVALID_ARGUMENT',
          )
        const { release } = await import('./commands/release')
        const released = await release(id, { withoutDocker: values['without-docker'] })
        if (values.json)
          await writeJsonResult({
            kind: 'result',
            value: { schemaVersion: 1, changed: true, released },
          })
        else
          logger.info(
            `Released project ${released.projectId} of ${released.root}, with its ports and names.`,
          )
        return
      }
      case 'status': {
        if (values.list) {
          const { ProjectOperation } = await import('./core/lease_store')
          const projects = ProjectOperation.listAllocated()
          if (values.json)
            await writeJsonResult({ kind: 'result', value: { schemaVersion: 1, projects } })
          else if (projects.length === 0) logger.info('No allocated projects.')
          else
            for (const project of projects)
              logger.info(`${project.projectId} (generation ${project.generation}) ${project.root}`)
          return
        }
        const mod = await import('./commands/status')
        if (values.json)
          await writeJsonResult({ kind: 'result', value: mod.readStatus(values.config) })
        else await mod.status({ config: values.config })
        return
      }
      case 'env': {
        const mod = await import('./commands/env')
        const changed = await mod.env(args[0], {
          executorEntrypoint: import.meta.path,
          config: values.config,
          force: values.force,
          profile: values.profile,
          exportCi: values['export-ci'],
        })
        await printJsonResult(values.config, values.json, changed)
        return
      }
      case 'ci': {
        const mod = await import('./commands/ci')
        const changed = await mod.ci(args[0], {
          executorEntrypoint: import.meta.path,
          onPortCheck: (check) => {
            portCheck = check
          },
          config: values.config,
          force: values.force,
          profile: values.profile,
          timeout: values.timeout,
          exportCi: values['export-ci'],
          tiltArgs: passthroughArgs,
        })
        await printJsonResult(values.config, values.json, changed)
        return
      }
      case 'check': {
        if (passthroughArgs.length === 0 || args.length > 1)
          throw new SiloError(
            'Usage: silo check [name] [options] -- <command> [args...]',
            'INVALID_ARGUMENT',
          )
        const unsupported = (['json', 'timeout', 'force', 'clean', 'without-docker'] as const).find(
          (option) => values[option],
        )
        if (unsupported)
          throw new SiloError(`silo check has no --${unsupported}.`, 'INVALID_ARGUMENT')
        const mod = await import('./commands/check')
        process.exitCode = await mod.check(args[0], {
          executorEntrypoint: import.meta.path,
          config: values.config,
          profile: values.profile,
          deleteCluster: values['delete-cluster'],
          command: passthroughArgs,
          interrupts: operationInterrupts!,
        })
        return
      }
      case 'run': {
        const mod = await import('./commands/run')
        const result = await mod.run({
          config: values.config,
          slots: values.slot ?? [],
          wait: values.wait,
          timeout: values.timeout,
          killAfter: values['kill-after'],
          command: passthroughArgs,
          json: values.json,
          executorEntrypoint: import.meta.path,
          signal: operationInterrupts?.signal,
        })
        // run settles its own interrupts: whichever of exit, deadline or signal came first decides.
        process.exitCode = result.run.exitCode
        if (values.json) await writeJsonResult({ kind: 'result', value: result })
        return
      }
      case 'profiles': {
        const mod = await import('./commands/profiles')
        await mod.profiles({ config: values.config })
        return
      }
      case 'version': {
        const version = await getVersion()
        if (isInteractive()) {
          console.log(colors.yellow(VERSION_SILO))
          console.log(colors.green(VERSION_GROUND))
          console.log('')
          console.log(`${colors.bold('silo')} ${colors.green(`v${version}`)}`)
          console.log('Isolated local development environments for Tilt and k3d.')
          console.log('')
          console.log(
            colors.dim('"War. War never changes. But your localhost can." - Silo Overseer'),
          )
        } else {
          console.log(`silo v${version}`)
        }
        return
      }
      default:
        printHelp()
    }
  }
  return operationInterrupts ? operationInterrupts.run(execute) : execute()
}

/** Errors that carry their own documented exit status (slot runs); everything else exits 1. */
const STATUS_CARRYING_ERRORS = new Set([
  'SLOT_UNAVAILABLE',
  'SLOT_WAIT_TIMEOUT',
  'SLOT_ACQUIRE_FAILED',
])

const exitCodeFor = (error: unknown): number => {
  if (!(error instanceof SiloError)) return 1
  if (error.code === 'INTERRUPTED') {
    const { signal } = error.details
    if (!isInterruptSignal(signal))
      throw new Error(`INTERRUPTED error without a known signal: ${String(signal)}`)
    return INTERRUPT_EXIT_CODES[signal]
  }
  const carried = error.details.exitCode
  if (
    STATUS_CARRYING_ERRORS.has(error.code) &&
    typeof carried === 'number' &&
    Number.isInteger(carried) &&
    carried > 0
  )
    return carried
  return 1
}

main()
  .catch(async (error: unknown) => {
    process.exitCode = exitCodeFor(error)
    if (jsonOutput) {
      if (jsonResultStarted)
        console.error(
          `silo error: ${error instanceof Error ? error.message : 'JSON output failed'}`,
        )
      else {
        try {
          await writeJsonResult({
            kind: 'result',
            value: { ...errorResult(error), ...(portCheck && { portCheck }) },
          })
        } catch (writeError) {
          console.error(
            `silo error: ${writeError instanceof Error ? writeError.message : 'JSON output failed'}`,
          )
        }
      }
      return
    }
    if (error instanceof SiloError) {
      console.error(`silo error: ${error.message}`)
    } else if (error instanceof Error) {
      console.error(`silo error: ${error.message}`)
    } else {
      console.error('silo error: unknown error')
    }
  })
  .finally(() => settleInterrupts())
