import { ProjectOperation } from '../core/lease_store'
import { fileMissing } from '../core/file_target'
import { SiloError } from '../utils/errors'
import { cleanUp, dropProject } from './cleanup'

type Released = { projectId: string; root: string; generation: number }

/** Cleans up one project whose folder is gone, its k3d cluster included. */
export const release = async (
  id: string,
  options: { withoutDocker: boolean },
): Promise<Released> => {
  const owner = ProjectOperation.openMissing(id)
  try {
    const { projectId, root, generation } = owner
    await cleanUp(owner, { k3d: true, withoutDocker: options.withoutDocker, workingDirectory: '/' })
    await dropProject(owner)
    return { projectId, root, generation }
  } finally {
    owner.finish()
  }
}

type Reference = { projectId: string; root: string }
type Pruned = { pruned: Reference[]; failed: (Reference & { code: string; message: string })[] }

/** Does that for every project whose folder is gone, and goes on after a failure. */
export const prune = async (): Promise<Pruned> => {
  const pruned: Reference[] = ProjectOperation.pruneIdle()
  const failed: Pruned['failed'] = []
  for (const { projectId, root } of ProjectOperation.listAllocated()) {
    try {
      if (!fileMissing(root)) continue
      await release(projectId, { withoutDocker: false })
      pruned.push({ projectId, root })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      failed.push({
        projectId,
        root,
        code: error instanceof SiloError ? error.code : 'SILO_ERROR',
        message: error.message,
      })
    }
  }
  return { pruned, failed }
}
