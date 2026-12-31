import { existsSync } from 'node:fs'
import { assertPublishedPorts } from '../backends/ownership'
import { tiltCi } from '../backends/tilt'
import { storedConfig } from '../core/allocation'
import { observeProcesses } from '../core/launch_processes'
import { ProjectOperation } from '../core/lease_store'
import type { Launch } from '../core/lease_types'
import { startOwnedCommand } from '../core/owned_command'
import { withCiEnv } from '../utils/ci'
import { SiloError } from '../utils/errors'
import {
  INTERRUPT_EXIT_CODES,
  LIFECYCLE_INTERRUPTS,
  OperationInterrupts,
  type InterruptSignal,
} from '../utils/interrupt'
import { logger } from '../utils/logger'
import { cleanUp } from './cleanup'
import { commandRoot, withAllocation, withStart } from './prepare'

/** A shell and the script it runs often pass on the same Ctrl-C, so one that follows this soon is not a second one. */
const SAME_INTERRUPT_MS = 1000

type CheckOptions = {
  config: string
  profile: string | undefined
  deleteCluster: boolean
  command: string[]
  executorEntrypoint: string
  interrupts: OperationInterrupts
}

const isRunningUp = (launch: Launch): boolean => {
  if (launch.kind !== 'tilt-up' || launch.phase !== 'running') return false
  const { supervisor, group } = observeProcesses(launch)
  return supervisor !== 'gone' || group !== 'gone'
}

const refuseBesideUp = (launches: readonly Launch[]): void => {
  if (launches.some(isRunningUp))
    throw new SiloError(
      'ALREADY_RUNNING: silo up runs in this folder. Run silo down first, or give the check a folder of its own.',
      'ALREADY_RUNNING',
    )
}

/** A cluster that was not made or not deleted to its end cannot be used again, so it goes in any case. */
const hasUnfinishedCluster = (owner: ProjectOperation): boolean => {
  const { state, lifecycle } = owner.current()!.allocation
  return !state.k3dClusterCreated || (lifecycle.cleanup?.ended === false && lifecycle.cleanup.k3d)
}

const removeStack = (owner: ProjectOperation, deleteCluster: boolean) =>
  cleanUp(owner, { k3d: deleteCluster || hasUnfinishedCluster(owner), withoutDocker: false })

/** Ends silo at the second interrupt. The first one ends the start or the command, and never the last cleanup. */
const endAtSecondInterrupt = (isRemoving: () => boolean): (() => void) => {
  let firstAt: number | null = null
  const interrupted = (signal: InterruptSignal) => {
    if (firstAt === null) {
      firstAt = performance.now()
      if (isRemoving())
        logger.warn('Removing the stack. Interrupt again to leave it to the next silo check here.')
      return
    }
    if (performance.now() - firstAt < SAME_INTERRUPT_MS) return
    try {
      logger.warn(
        'Stopped before the stack was removed. The next silo check here removes it, and so does silo down.',
      )
    } finally {
      process.exit(INTERRUPT_EXIT_CODES[signal])
    }
  }
  const handlers = LIFECYCLE_INTERRUPTS.map(
    (signal) => [signal, () => interrupted(signal)] as const,
  )
  for (const [signal, handler] of handlers) process.on(signal, handler)
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

const runCommand = async (
  owner: ProjectOperation,
  command: string[],
  env: Record<string, string>,
): Promise<number> => {
  const { launch, exited } = await startOwnedCommand(owner, command, {
    kind: 'check',
    env,
    timeoutMs: null,
    capture: false,
    output: 'stdout',
  })
  return owner.recordEnd(launch.id, (await exited).exitCode)
}

/**
 * Starts the stack, runs the command and removes the stack, all in one
 * operation, so nothing else can work on the project meanwhile. Returns the
 * command's exit code.
 */
export const check = async (name: string | undefined, options: CheckOptions): Promise<number> => {
  const { interrupts, deleteCluster } = options
  // Before the operation, because that would already convert a running project of silo 1.4.
  if (existsSync(options.config))
    refuseBesideUp(ProjectOperation.inspect(commandRoot(options.config))?.launches ?? [])
  let isRemoving = false
  const stopWatching = endAtSecondInterrupt(() => isRemoving)
  try {
    return await withAllocation(
      name,
      { ...options, force: false },
      async (owner, allocation) => {
        const webMode = storedConfig(allocation).tilt?.webMode
        const start = () =>
          withStart(owner, undefined, async (env) => {
            await tiltCi(owner, withCiEnv(env), { timeout: undefined, extraArgs: [], webMode })
            await assertPublishedPorts(owner)
            logger.info(`The stack is ready. Running ${options.command.join(' ')}`)
            return runCommand(owner, options.command, env)
          })
        const remove = async (): Promise<void> => {
          if (owner.current()!.allocation.lifecycle.start === null) return
          isRemoving = true
          interrupts.answer()
          try {
            // A scope of its own: an interrupt that ended the start must not end this too.
            const { keptCluster } = await new OperationInterrupts('check', []).run(() =>
              removeStack(owner, deleteCluster),
            )
            logger.info(
              keptCluster
                ? 'Removed the stack. The k3d cluster stays for the next run; --delete-cluster removes it too.'
                : 'Removed the stack.',
            )
          } catch (error) {
            logger.warn(
              `The stack is not removed: ${error instanceof Error ? error.message : String(error)} The next silo check here tries again, and so does silo down.`,
            )
          }
        }
        let exitCode: number
        try {
          exitCode = await start()
        } catch (error) {
          await remove()
          if (!interrupts.signal.aborted) throw error
          const { details } = interrupts.signal.reason as SiloError
          throw new SiloError(`check interrupted by ${String(details.signal)}.`, 'INTERRUPTED', {
            details,
          })
        }
        await remove()
        return exitCode
      },
      undefined,
      async (owner) => {
        if (!owner.current()) return
        refuseBesideUp(owner.launches())
        await removeStack(owner, deleteCluster)
      },
    )
  } finally {
    stopWatching()
  }
}
