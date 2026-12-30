import { removeOwned } from '../backends/cleanup'
import { checkPortListeners } from '../backends/port_listeners'
import type { ProjectOperation } from '../core/lease_store'
import { stopLaunch } from '../core/owned_command'
import { logger } from '../utils/logger'

type CleanupOptions = {
  k3d: boolean
  /** For an engine that no longer exists: stops processes, and asks and removes nothing in Docker. */
  withoutDocker: boolean
  /** Where the Docker CLI runs when the project's folder is gone. */
  workingDirectory?: string
}

/**
 * Stops what the project runs and removes what it owns in Docker. Every step
 * can be repeated, so after a failure or a crash the same command finishes it.
 */
export const cleanUp = async (
  owner: ProjectOperation,
  { withoutDocker, ...options }: CleanupOptions,
): Promise<{ stopped: boolean; keptCluster: boolean }> => {
  // A project that never started anything owns nothing, whatever has its names in Docker.
  if (owner.current()!.allocation.lifecycle.start === null)
    return { stopped: false, keptCluster: false }
  owner.beginCleanup(options.k3d)
  try {
    let stopped = false
    for (const launch of owner.launches())
      if (launch.phase === 'running' && (await stopLaunch(launch))) stopped = true
    owner.settleLaunches()
    const { keptCluster } = withoutDocker
      ? { keptCluster: false }
      : await removeOwned(owner, options)
    if (withoutDocker)
      logger.warn(
        'Docker was not checked. Containers, networks and clusters of this project may still exist there.',
      )
    owner.endCleanup(!keptCluster)
    return { stopped, keptCluster }
  } catch (error) {
    owner.noteProblem(error)
    throw error
  }
}

/** Deletes the generated files, then the record with its ports and names. */
export const dropProject = async (owner: ProjectOperation): Promise<void> => {
  await checkPortListeners(owner.current()!.allocation.state.ports, [], async () => [])
  let foreign: string[]
  try {
    foreign = owner.removeFiles()
  } catch (error) {
    owner.noteProblem(error)
    throw error
  }
  owner.retire()
  for (const file of foreign) logger.warn(`Left ${file}: silo did not generate it.`)
}
