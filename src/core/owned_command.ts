import { ProjectOperation, type CompletionKey } from './lease_store'
import type { ExecutorCompletion, RunningLaunch } from './lease_types'
import { bootId, observeProcesses } from './launch_processes'
import { KILL_SETTLE_MS, signalUnlessGone, stopGroup } from './process_group'
import { processIdentity, readIdentity, type IdentityProbe } from './process_identity'
import { SiloError } from '../utils/errors'
import { withTimeout, observe, raceOperations, type Cancellable } from '../utils/timeout'
import { logger } from '../utils/logger'
import { LAUNCH_START_TIMEOUT_MS, TILT_DRAIN_GRACE_MS } from './constants'
import { janitorBinary } from './janitor'

const MAX_OUTPUT_BYTES = 1024 * 1024

/** How long a stopped group may take to leave: Janitor's grace plus margin for the process table. */
export const drainWindowMs = (graceMs: number): number => graceMs + 5000
const JOURNAL_POLL_MS_MIN = 50
const JOURNAL_POLL_MS_MAX = 1000

// Bun reads a .env file in the folder it starts in, which would bring back variables that silo removed.
const executorCommand = (entrypoint: string): string[] =>
  'isStandaloneExecutable' in Bun && Bun.isStandaloneExecutable === true
    ? [process.execPath, '__silo_execute']
    : [process.execPath, '--no-env-file', entrypoint, '__silo_execute']

/** A supervisor is this account's process and leads its own group. */
const supervisorIdentity = async (
  pid: number,
  timeoutMs = LAUNCH_START_TIMEOUT_MS,
): Promise<string | null> => {
  const value = await processIdentity(pid, timeoutMs)
  if (value === null) return null
  const [uid, group] = value.split(/\s+/, 2)
  if (Number(uid) !== process.geteuid?.() || Number(group) !== pid) return null
  return value
}

type CommandOptions = {
  kind: string
  env?: Record<string, string>
  timeoutMs: number | null
  capture?: boolean
  output?: OutputSink
}
type CommandResult = { exitCode: number; stdout: string; stderr: string }
export type RunningCommand = {
  launch: RunningLaunch
  exited: Promise<CommandResult>
  stop: () => void
}

const firstLine = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
  const decoder = new TextDecoder()
  let value = ''
  while (value.length < 4096) {
    const chunk = await reader.read()
    if (chunk.done) throw new SiloError('Launch gate exited before its handshake', 'LAUNCH_FAILED')
    value += decoder.decode(chunk.value, { stream: true })
    const end = value.indexOf('\n')
    if (end >= 0) {
      if (end !== value.length - 1)
        throw new SiloError('Launch gate produced output before its grant', 'LAUNCH_FAILED')
      return value.slice(0, end)
    }
  }
  throw new SiloError('Oversized launch handshake', 'LAUNCH_FAILED')
}

/** Where uncaptured output goes: stderr keeps stdout free for structured results. */
type OutputSink = 'stdout' | 'stderr'

const drain = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  capture: boolean,
  target: OutputSink = 'stderr',
): Cancellable<string> => {
  const decoder = new TextDecoder()
  const sink = capture ? null : (target === 'stdout' ? Bun.stdout : Bun.stderr).writer()
  let ending: Promise<number> | undefined
  const end = () => (ending ??= Promise.resolve(sink?.end() ?? 0))
  let text = ''
  let size = 0
  let stopped = false
  const copy = async (): Promise<string> => {
    while (!stopped) {
      const chunk = await reader.read()
      if (chunk.done) {
        await end()
        return text + decoder.decode()
      }
      if (sink) {
        text = (text + decoder.decode(chunk.value, { stream: true })).slice(-4096)
        await sink.write(chunk.value)
        await sink.flush()
      } else {
        size += chunk.value.byteLength
        if (size > MAX_OUTPUT_BYTES)
          throw new SiloError('Command output exceeds 1 MiB', 'COMMAND_OUTPUT_LIMIT')
        text += decoder.decode(chunk.value, { stream: true })
      }
    }
    return text
  }
  const copied = observe(copy())
  let abandon: (text: string) => void
  const abandoned = new Promise<string>((resolve) => {
    abandon = resolve
  })
  const release = async () => {
    stopped = true
    void copied.cancel()
    await reader.cancel()
  }
  const result = raceOperations([
    { result: copied.result, cancel: release },
    { result: abandoned, cancel: () => {} },
  ]).finally(() => {
    try {
      // Normal EOF awaits the flush above. On abandonment, end stops new
      // writes and unref releases the native flush from process lifetime.
      // The shared output descriptor stays with the caller.
      void observe(end()).cancel()
    } finally {
      sink?.unref()
      reader.releaseLock()
    }
  })
  return {
    result,
    cancel: async () => {
      abandon(text)
      await result
    },
  }
}

type CompletionWatch<T> = { completion: Promise<T>; stop: () => void }

/**
 * The store offers no change event, so the executor's fact is polled with
 * bounded backoff until stopped. The watch holds only the fact's immutable
 * key, never the operation that started the launch: an until-stop command
 * outlives that operation, and `down` needs the project free meanwhile.
 *
 * The fact only lets the command finish before its supervisor exits; it is
 * never the sole evidence of the result, which the caller imports durably
 * afterwards. A failed read therefore just yields no fact for that poll and
 * cannot, by itself, end or signal the command.
 */
const watchCompletion = <T>(label: string, read: () => T | null): CompletionWatch<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let readFailureLogged = false
  const completion = new Promise<T>((resolve) => {
    const poll = (delayMs: number) => {
      timer = setTimeout(() => {
        if (stopped) return
        let fact: T | null = null
        try {
          fact = read()
        } catch (error) {
          if (!readFailureLogged)
            logger.verbose(
              `Completion read for ${label} failed; retrying:`,
              error instanceof Error ? error.message : String(error),
            )
          readFailureLogged = true
        }
        if (fact) resolve(fact)
        else poll(Math.min(delayMs * 2, JOURNAL_POLL_MS_MAX))
      }, delayMs)
    }
    poll(JOURNAL_POLL_MS_MIN)
  })
  return {
    completion,
    stop: () => {
      stopped = true
      clearTimeout(timer)
    },
  }
}

const settlesWithin = async (promise: Promise<unknown>, timeoutMs: number): Promise<boolean> => {
  try {
    await withTimeout(observe(promise), timeoutMs, 'command completion observation')
    return true
  } catch (error) {
    if (error instanceof SiloError && error.code === 'TIMEOUT') return false
    throw error
  }
}

/** Commands that belong to the user: an interactive Tilt session, and what `silo check` runs. */
const UNTIL_STOPPED: ReadonlySet<string> = new Set(['tilt-up', 'check'])

export const startOwnedCommand = async (
  owner: ProjectOperation,
  command: string[],
  options: CommandOptions,
): Promise<RunningCommand> => {
  if (options.timeoutMs === null && !UNTIL_STOPPED.has(options.kind))
    throw new Error('Only a command that the user waits for may run without a limit')
  const intent = owner.planLaunch({ kind: options.kind, command })
  const key: CompletionKey = {
    storePath: owner.storePath,
    projectId: owner.projectId,
    generation: owner.generation,
    launchId: intent.id,
  }
  let launch: RunningLaunch | undefined
  const { exited, stop } = await startGate<ExecutorCompletion>({
    id: intent.id,
    root: owner.root,
    executorEntrypoint: owner.executorEntrypoint,
    executorArgs: [
      intent.id,
      owner.root,
      owner.projectId,
      String(owner.generation),
      owner.completionJournal,
    ],
    kind: options.kind,
    env: options.env,
    timeoutMs: options.timeoutMs,
    graceMs: TILT_DRAIN_GRACE_MS,
    teardown: 'group',
    capture: options.capture ?? true,
    output: options.output ?? 'stderr',
    signal: owner.signal,
    grant: ({ supervisorPid, leaderPid, groupId }) => {
      launch = { ...intent, phase: 'running', supervisorPid, leaderPid, groupId, bootId: bootId() }
      owner.recordRunning(launch)
      return JSON.stringify(launch)
    },
    readCompletion: () => ProjectOperation.readExecutorCompletion(key),
    failureDetails: { launchId: intent.id, generation: owner.generation },
  })
  return {
    launch: launch!,
    exited: exited.then(({ exitCode, stdout, stderr }) => ({ exitCode, stdout, stderr })),
    stop,
  }
}

/** The executor group a gate reported and the parent verified, before any grant. */
type GateIdentity = {
  supervisorPid: number
  supervisorIdentity: string
  leaderPid: number
  groupId: number
}

/** What to launch under one Janitor-supervised executor group, and how its grant is durably recorded. */
type GateLaunch = {
  id: string
  root: string
  executorEntrypoint: string
  executorArgs: readonly string[]
  kind: string
  env: Record<string, string> | undefined
  timeoutMs: number | null
  /** Janitor's SIGTERM-to-SIGKILL grace for every stop of this group. */
  graceMs: number
  /**
   * What a stop reaches: the executor group only, or also the descendants
   * Janitor proves still descend from the executor when the stop begins.
   */
  teardown: 'group' | 'descendants'
  capture: boolean
  output: OutputSink
  /** Cancels startup; for a gate that stops itself, also the running command. */
  signal: AbortSignal | undefined
  /** Records the verified group as the launch's owner; returns the grant line the executor receives. */
  grant: (identity: GateIdentity) => string
  failureDetails: Readonly<Record<string, unknown>>
}

/**
 * A gate that stops itself on its timeout or interrupt and reads its
 * completion fact from the store. Project launches and slot runs differ only
 * in these bindings.
 */
type Gate<Fact extends { exitCode: number }> = GateLaunch & { readCompletion: () => Fact | null }
type GateResult<Fact> = {
  exitCode: number
  stdout: string
  stderr: string
  completion: Fact | null
}
type RunningGate<Fact> = {
  identity: GateIdentity
  exited: Promise<GateResult<Fact>>
  stop: () => void
}

type OpenGate = {
  proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>
  identity: GateIdentity
  /**
   * The executor's identity read before its grant, while it can only be
   * waiting for that grant. A later read that differs means it exited, even
   * while its supervisor has not reaped it.
   */
  leader: IdentityProbe
  stdout: Cancellable<string>
  stderr: Cancellable<string>
  /** The supervisor's exit status and both output streams. */
  finished: Promise<[number, string, string]>
  /** SIGTERM to this launch's own supervisor, if Bun has not yet reaped it. */
  signalSupervisor: (signal: 'SIGTERM' | 'SIGKILL') => void
  /** Stops the supervisor, waits one drain window for it, then abandons the output. */
  stopAndDrain: () => Promise<void>
  stopTimeoutMs: number
}

/** Spawns the supervisor, verifies the group it reports, and grants it; every refusal stops and drains first. */
const openGate = async (gate: GateLaunch): Promise<OpenGate> => {
  gate.signal?.throwIfAborted()
  const startupDeadline =
    Date.now() + Math.min(gate.timeoutMs ?? LAUNCH_START_TIMEOUT_MS, LAUNCH_START_TIMEOUT_MS)
  const startupRemaining = () => {
    const remaining = startupDeadline - Date.now()
    if (remaining <= 0) throw new SiloError('Timed out waiting for launch identity', 'TIMEOUT')
    return remaining
  }
  const env = { ...process.env, ...gate.env }
  const proc = Bun.spawn(
    [
      janitorBinary(env),
      ...(gate.teardown === 'group' ? ['--pgroup-only'] : []),
      '--watch-pid',
      String(process.pid),
      '--grace-ms',
      String(gate.graceMs),
      '--',
      ...executorCommand(gate.executorEntrypoint),
      ...gate.executorArgs,
    ],
    {
      cwd: gate.root,
      env,
      detached: true,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  // Bun reaps the supervisor itself; once it has, the handle's PID may be
  // reused, so only a handle with no recorded exit is signalled.
  const signalSupervisor = (signal: 'SIGTERM' | 'SIGKILL') => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal)
  }
  const stdoutReader = proc.stdout.getReader()
  const stderrReader = proc.stderr.getReader()
  const stderr = drain(stderrReader, gate.capture)
  let stdout: Cancellable<string> | undefined
  const stopTimeoutMs = drainWindowMs(gate.graceMs)
  const stopAndDrain = async () => {
    signalSupervisor('SIGTERM')
    try {
      await withTimeout(observe(proc.exited), stopTimeoutMs, 'supervisor drain')
    } finally {
      await Promise.all([stdout ? stdout.cancel() : stdoutReader.cancel(), stderr.cancel()])
    }
  }
  try {
    const handshakeTimeout = startupRemaining()
    const handshake = await withTimeout(
      { result: firstLine(stdoutReader), cancel: () => stdoutReader.cancel() },
      handshakeTimeout,
      'launch gate',
      gate.signal,
    )
    const parts = /^SILO_GATE (\S+) (\d+) (\d+)$/.exec(handshake)
    const leaderPid = Number(parts?.[2])
    const groupId = Number(parts?.[3])
    if (
      parts?.[1] !== gate.id ||
      !Number.isSafeInteger(leaderPid) ||
      leaderPid <= 1 ||
      groupId !== leaderPid
    ) {
      throw new SiloError('Launch gate did not report its actual group leader', 'LAUNCH_FAILED')
    }
    // Concurrent, so the executor's read adds no time to the startup budget.
    const [supervisor, leader] = await Promise.all([
      supervisorIdentity(proc.pid, startupRemaining()),
      readIdentity(leaderPid, startupRemaining(), startupDeadline),
    ])
    if (!supervisor?.includes(gate.id))
      throw new SiloError('Cannot verify launch supervisor', 'LAUNCH_FAILED')
    startupRemaining()
    gate.signal?.throwIfAborted()
    const identity: GateIdentity = {
      supervisorPid: proc.pid,
      supervisorIdentity: supervisor,
      leaderPid,
      groupId,
    }
    void proc.stdin.write(`${gate.grant(identity)}\n`)
    void proc.stdin.end()
    stdout = drain(stdoutReader, gate.capture, gate.output)
    const finished = Promise.all([proc.exited, stdout.result, stderr.result])
    return {
      proc,
      identity,
      leader,
      stdout,
      stderr,
      finished,
      signalSupervisor,
      stopAndDrain,
      stopTimeoutMs,
    }
  } catch (error) {
    void proc.stdin.end()
    await stopAndDrain()
    const exitCode = proc.exitCode ?? 1
    const diagnostic = await stderr.result
    if (error instanceof SiloError && error.code === 'LAUNCH_FAILED') {
      throw new SiloError(
        `${error.message}; supervisor exited ${exitCode}. ${diagnostic.slice(-4096)}`.trimEnd(),
        error.code,
        {
          cause: error,
          details: { ...error.details, ...gate.failureDetails, supervisorExitCode: exitCode },
        },
      )
    }
    throw error
  }
}

const startGate = async <Fact extends { exitCode: number }>(
  gate: Gate<Fact>,
): Promise<RunningGate<Fact>> => {
  const { proc, identity, finished, stopAndDrain, stopTimeoutMs, signalSupervisor } =
    await openGate(gate)
  const journal = watchCompletion(`${gate.kind} ${gate.id}`, gate.readCompletion)
  // The result is known once the supervisor exits or the executor's fact is
  // journaled. Neither a supervisor that misses its child's exit nor an
  // escaped descendant holding the inherited pipes may then hold the command
  // open: both get one stop window, after which only this launch's own
  // supervisor handle is signalled and the pipes are abandoned.
  const complete = async (): Promise<GateResult<Fact>> => {
    const journaled = await raceOperations<Fact | null>([
      observe(proc.exited.then(() => null)),
      observe(finished.then(() => null)),
      { result: journal.completion, cancel: journal.stop },
    ])
    if (!(await settlesWithin(finished, stopTimeoutMs))) {
      await stopAndDrain()
    }
    const [supervisorExitCode, stdoutText, stderrText] = await finished
    return {
      exitCode: journaled?.exitCode ?? supervisorExitCode,
      stdout: stdoutText,
      stderr: stderrText,
      completion: journaled,
    }
  }
  const completed = complete()
    .catch(async (error) => {
      await stopAndDrain()
      throw error
    })
    .finally(journal.stop)
  const exited = withTimeout(
    { result: completed, cancel: stopAndDrain },
    gate.timeoutMs,
    gate.kind,
    gate.signal,
  )
  return { identity, exited, stop: () => signalSupervisor('SIGTERM') }
}

/** How the supervisor ended: its exit status, or the signal that killed it. */
export type SupervisorEnd = { code: number | null; signal: string | null }

/** Output still open this long after the supervisor exits is abandoned. */
const REPORT_WINDOW_MS = 5000

/**
 * A gate whose caller decides every stop: nothing here signals the
 * supervisor except the caller's own `stop` and `kill`, and no promise here
 * rejects for an interrupt. `report` settles once the supervisor has exited.
 */
export type RunGate = {
  identity: GateIdentity
  /** The executor's identity before its grant; see OpenGate. */
  leader: IdentityProbe
  supervisorEnd: Promise<SupervisorEnd>
  /** The supervisor's exit status and the command's output. */
  report: Promise<{ exitCode: number; stderr: string }>
  /** SIGTERM to the supervisor, which drains the group. */
  stop: () => void
  /** SIGKILL to the supervisor itself; the group is left as it is. */
  kill: () => void
}

export const startRunGate = async (gate: Omit<GateLaunch, 'timeoutMs'>): Promise<RunGate> => {
  const { proc, identity, leader, stdout, stderr, finished, signalSupervisor } = await openGate({
    ...gate,
    timeoutMs: null,
  })
  const supervisorEnd = proc.exited.then((): SupervisorEnd => ({
    code: proc.exitCode,
    signal: proc.signalCode === null ? null : String(proc.signalCode),
  }))
  const report = proc.exited.then(async (exitCode) => {
    // A descendant that escaped the group may still hold the inherited pipes.
    if (!(await settlesWithin(finished, REPORT_WINDOW_MS)))
      await Promise.all([stdout.cancel(), stderr.cancel()])
    const [, , stderrText] = await finished
    return { exitCode, stderr: stderrText }
  })
  return {
    identity,
    leader,
    supervisorEnd,
    report,
    stop: () => signalSupervisor('SIGTERM'),
    kill: () => signalSupervisor('SIGKILL'),
  }
}

/** Runs one command to its end and records that; an exit code other than 0 throws. */
export const runOwnedCommand = async (
  owner: ProjectOperation,
  command: string[],
  options: CommandOptions,
): Promise<void> => {
  const running = await startOwnedCommand(owner, command, options)
  const result = await running.exited
  const exitCode = await owner.recordEnd(running.launch.id, result.exitCode)
  if (exitCode !== 0)
    throw commandFailure({ ...result, exitCode }, options.kind, {
      launchId: running.launch.id,
      generation: owner.generation,
    })
}

export const commandFailure = (
  result: CommandResult,
  kind: string,
  details: { launchId: string; generation: number },
): SiloError => {
  const output = `${result.stdout}\n${result.stderr}`
  const binding =
    /address already in use|port is already allocated|failed to bind|EADDRINUSE/i.test(output)
  const code = binding ? 'PORT_BIND_CONFLICT' : 'COMMAND_FAILED'
  return new SiloError(`${code}: ${kind} exited ${result.exitCode}. ${output.slice(-4096)}`, code, {
    details,
  })
}

/**
 * Stops one recorded command, however its supervisor ended, and returns
 * whether anything of it was running. Signals only processes that are still
 * the recorded ones.
 */
export const stopLaunch = async (launch: RunningLaunch): Promise<boolean> => {
  const first = observeProcesses(launch)
  if (first.supervisor === 'gone' && first.group === 'gone') return false
  const ended = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    for (
      let delayMs = JOURNAL_POLL_MS_MIN;
      ;
      delayMs = Math.min(delayMs * 2, JOURNAL_POLL_MS_MAX)
    ) {
      const now = observeProcesses(launch)
      if (now.supervisor === 'gone' && now.group === 'gone') return true
      if (now.supervisor === 'gone' || Date.now() >= deadline) return false
      await Bun.sleep(delayMs)
    }
  }
  if (first.supervisor === 'ours') {
    // Janitor drains the command's group before it exits.
    signalUnlessGone(launch.supervisorPid, 'SIGTERM')
    if (await ended(drainWindowMs(TILT_DRAIN_GRACE_MS))) return true
    if (observeProcesses(launch).supervisor === 'ours')
      signalUnlessGone(launch.supervisorPid, 'SIGKILL')
  }
  const outcome = await stopGroup({
    groupId: launch.groupId,
    graceMs: TILT_DRAIN_GRACE_MS,
    owned: async () => observeProcesses(launch).group,
  })
  if (outcome === 'unknown' || outcome === 'survived-kill' || !(await ended(KILL_SETTLE_MS))) {
    const why =
      outcome === 'survived-kill'
        ? 'is still running after SIGKILL'
        : "may still be running, but silo cannot tell whether it is this project's, so it sent no signal"
    throw new SiloError(
      `CLEANUP_REQUIRED: process group ${launch.groupId} (${launch.kind}) ${why}. Look at it with ps -o pid,command -g ${launch.groupId}, stop it, then run the cleanup again.`,
      'CLEANUP_REQUIRED',
    )
  }
  return true
}
