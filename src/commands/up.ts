import { ProjectOperation } from '../core/lease_store'
import { storedConfig } from '../core/allocation'
import { refreshEnvAndLockfile, writeEnvAndLockfile } from '../core/env'
import { writeKubeconfig } from '../backends/k3d'
import { startTilt } from '../backends/tilt'
import type { PortCheck } from '../backends/port_listeners'
import { logger, logKeyValues } from '../utils/logger'
import { runningStackHintLines } from '../utils/breadcrumbs'
import { SiloError } from '../utils/errors'
import { commandFailure, type RunningCommand } from '../core/owned_command'
import { withAllocation, withStart } from './prepare'

type Started = { command: RunningCommand; root: string; projectId: string; generation: number }

/** Records that Tilt ended, unless `down` or a later start already took the project over. */
const recordTiltEnd = async (
  started: Started,
  supervisorExitCode: number,
): Promise<number | null> => {
  let owner: ProjectOperation | null
  try {
    owner = await ProjectOperation.openExisting(started.root)
  } catch (error) {
    if (error instanceof SiloError && error.code === 'BUSY') return null
    throw error
  }
  if (!owner) return null
  try {
    if (owner.projectId !== started.projectId || owner.generation !== started.generation)
      return null
    if (
      !owner
        .launches()
        .some((launch) => launch.id === started.command.launch.id && launch.phase === 'running')
    )
      return null
    const exitCode = await owner.recordEnd(started.command.launch.id, supervisorExitCode)
    owner.recordTilt(null)
    if (exitCode !== 0) owner.noteProblem(`Tilt exited ${exitCode}`)
    refreshEnvAndLockfile(owner)
    return exitCode
  } finally {
    owner.finish()
  }
}

export const up = async (
  name: string | undefined,
  options: {
    config: string
    force: boolean
    profile: string | undefined
    executorEntrypoint?: string
    onPortCheck?: (check: PortCheck) => void
  },
): Promise<boolean> => {
  const started = await withAllocation(
    name,
    options,
    async (owner, allocation): Promise<Started | null> => {
      const { start, cleanup } = allocation.lifecycle
      // Tilt can outlive a start or a cleanup that was killed; that is not a running stack.
      const settled = start?.ended === true && cleanup?.ended !== false
      const existing =
        settled && owner.phase() === 'running'
          ? owner
              .launches()
              .find((launch) => launch.phase === 'running' && launch.kind === 'tilt-up')
          : undefined
      if (existing) {
        writeEnvAndLockfile(owner)
        if (allocation.state.k3dClusterCreated) await writeKubeconfig(owner)
        logger.info(
          `Instance '${allocation.state.name}' is already running; generation ${owner.generation}`,
        )
        logKeyValues('Ports', allocation.state.ports)
        logger.info('Run down before changing it. Parallel stacks need separate roots and names.')
        return null
      }
      return withStart(owner, options.onPortCheck, async (env) => {
        const command = await startTilt(owner, env, storedConfig(allocation).tilt?.webMode)
        owner.recordTilt(command.launch.supervisorPid)
        refreshEnvAndLockfile(owner)
        const { state, urls } = owner.current()!.allocation
        runningStackHintLines({
          tiltRunning: true,
          tiltPort: state.ports.TILT_PORT,
          urls,
          kubeconfigPath: state.identity.kubeconfigPath,
        }).forEach((line) => logger.info(line))
        return {
          command,
          root: owner.root,
          projectId: owner.projectId,
          generation: owner.generation,
        }
      })
    },
  )
  if (!started) return false
  const result = await started.command.exited
  const exitCode = await recordTiltEnd(started, result.exitCode)
  if (exitCode !== null && exitCode !== 0)
    throw commandFailure({ ...result, exitCode }, 'tilt-up', {
      launchId: started.command.launch.id,
      generation: started.generation,
    })
  return true
}
