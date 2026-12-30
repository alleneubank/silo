import { ProjectOperation } from '../core/lease_store'
import { writeEnvAndLockfile } from '../core/env'
import { logger } from '../utils/logger'
import { SiloError } from '../utils/errors'
import { cleanUp, dropProject } from './cleanup'
import { commandRoot } from './prepare'

export const down = async (options: {
  config: string
  'delete-cluster': boolean
  clean: boolean
  'without-docker': boolean
  executorEntrypoint?: string
}): Promise<boolean> => {
  if (options['without-docker'] && !options.clean)
    throw new SiloError(
      "--without-docker needs --clean: it drops the project's files and record.",
      'INVALID_ARGUMENT',
    )
  const owner = await ProjectOperation.openExisting(
    commandRoot(options.config),
    options.executorEntrypoint === undefined
      ? {}
      : { executorEntrypoint: options.executorEntrypoint },
  )
  if (!owner) {
    logger.info('No allocated instance. Nothing to stop.')
    return false
  }
  try {
    if (!owner.current()) {
      if (!options.clean) {
        logger.info('No allocated instance. Nothing to stop.')
        return false
      }
      owner.retire()
      logger.info('Deleted the unallocated project record.')
      return true
    }
    const before = owner.phase()
    const { stopped, keptCluster } = await cleanUp(owner, {
      k3d: options['delete-cluster'],
      withoutDocker: options['without-docker'],
    })
    if (options.clean) {
      if (keptCluster) {
        throw new SiloError(
          "CLEANUP_REQUIRED: the k3d cluster is still there, so silo kept the project's files, ports and names. Run silo down --delete-cluster --clean to remove it too.",
          'CLEANUP_REQUIRED',
        )
      }
      await dropProject(owner)
      logger.info("Removed the project's generated files and freed its ports and names.")
      return true
    }
    writeEnvAndLockfile(owner)
    const what = stopped ? 'Stopped' : 'Nothing was running'
    logger.info(
      `${what}; ${keptCluster ? 'the k3d cluster stays until down --delete-cluster, and ' : ''}ports and names stay reserved until down --clean.`,
    )
    return owner.phase() !== before
  } finally {
    owner.finish()
  }
}
