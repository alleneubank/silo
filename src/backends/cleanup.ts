import { K3D_DELETE_TIMEOUT_MS } from '../core/constants'
import type { ProjectOperation } from '../core/lease_store'
import { SiloError } from '../utils/errors'
import {
  assertSameEngine,
  removeObjects,
  volumeUsers,
  type DockerObject,
  type EngineContext,
} from './docker'
import { engineContext, ownedObjects } from './ownership'

const left = async (
  object: DockerObject,
  context: EngineContext,
  errors: string,
): Promise<SiloError> => {
  if (object.kind === 'volume') {
    const users = await volumeUsers(object.name, context)
    if (users.length > 0) {
      return new SiloError(
        `CLEANUP_REQUIRED: container ${users.join(', ')} of somebody else uses the k3d image cache ${object.name}, so silo kept the cache and the project's record. Once that container is gone, run the cleanup again.`,
        'CLEANUP_REQUIRED',
      )
    }
  }
  return new SiloError(
    `CLEANUP_REQUIRED: ${object.kind} ${object.name} (${object.id}) is still there. ${errors.slice(-2048)}`.trimEnd(),
    'CLEANUP_REQUIRED',
  )
}

/**
 * Removes what carries the project's marks, then lists again: only that second
 * listing tells what is gone. Named volumes are never touched. Without `k3d`
 * the cluster stays.
 */
export const removeOwned = async (
  owner: ProjectOperation,
  options: { k3d: boolean; workingDirectory?: string },
): Promise<{ keptCluster: boolean }> => {
  const context = {
    ...engineContext(owner),
    ...(options.workingDirectory === undefined ? {} : { root: options.workingDirectory }),
  }
  await assertSameEngine(context)
  const list = () => ownedObjects(owner, context)
  const found = await list()
  const errors: string[] = []
  // Containers hold networks and volumes in use, so they go first.
  for (const kind of ['container', 'network', 'volume'] as const) {
    const ids = found
      .filter(({ object, as }) => object.kind === kind && (options.k3d || as === 'project'))
      .map(({ object }) => object.id)
    if (ids.length === 0) continue
    const { exitCode, stderr } = await removeObjects(kind, ids, context, K3D_DELETE_TIMEOUT_MS)
    if (exitCode !== 0) errors.push(stderr.trim())
  }
  const remaining = await list()
  // A listing of another engine, after a switch meanwhile, would show nothing left.
  await assertSameEngine(context)
  const missed = remaining.find(({ as }) => options.k3d || as === 'project')
  if (missed) throw await left(missed.object, context, errors.join('\n'))
  return { keptCluster: remaining.length > 0 }
}
