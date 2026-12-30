import type { Allocation, Claim } from '../core/lease_types'
import type { ProjectOperation } from '../core/lease_store'
import { SiloError } from '../utils/errors'
import { inspectContainers, listObjects, type DockerObject, type EngineContext } from './docker'

/** The marks of one project: silo's label, and the names it gave to Compose and k3d. */
type ProjectMarks = { projectId: string; composeName: string; cluster: string | undefined }

export const projectMarks = (
  projectId: string,
  { state: { identity } }: Pick<Allocation, 'state'>,
): ProjectMarks => ({
  projectId,
  composeName: identity.composeName,
  cluster: identity.k3dClusterName,
})

export const imageCacheName = (cluster: string): string => `k3d-${cluster}-images`

/**
 * What an object is to this project: null is somebody else's. No volume but
 * k3d's image cache is ever ours, because volumes hold people's data.
 */
export const ownedAs = (
  object: DockerObject,
  marks: ProjectMarks,
): 'project' | 'k3d' | 'image-cache' | null => {
  if (object.kind === 'volume') {
    return marks.cluster !== undefined &&
      object.silo === marks.projectId &&
      object.name === imageCacheName(marks.cluster)
      ? 'image-cache'
      : null
  }
  if (object.cluster !== '') return object.cluster === marks.cluster ? 'k3d' : null
  return object.silo === marks.projectId || object.compose === marks.composeName ? 'project' : null
}

export const engineContext = (owner: ProjectOperation): EngineContext => {
  const engine = owner.current()?.allocation.engine
  if (!engine) throw new Error('A Docker query requires the engine recorded by an allocation')
  return { root: owner.root, signal: owner.signal, engine }
}

const claimed = (object: DockerObject, claims: Claim[]): boolean =>
  claims.some(
    (claim) =>
      claim.domain === object.kind &&
      (claim.resource === object.name ||
        (claim.prefix === true && object.name.startsWith(claim.resource))),
  )

/**
 * Before a project starts anything, whatever has its names or marks belongs to
 * somebody else. Volumes are different, because cleanup keeps them: one that
 * Compose made under this project's name is its data from an earlier run, and
 * after a cleanup (`keptVolumes`) so is any other under its names.
 */
export const assertNothingThere = async (
  marks: ProjectMarks,
  claims: Claim[],
  context: EngineContext,
  keptVolumes: boolean,
): Promise<void> => {
  const isCache = (object: DockerObject) =>
    marks.cluster !== undefined && object.name === imageCacheName(marks.cluster)
  const isKeptData = (object: DockerObject) =>
    object.kind === 'volume' &&
    !isCache(object) &&
    (keptVolumes || object.compose === marks.composeName)
  const existing = (await listObjects(context)).find(
    (object) => (claimed(object, claims) && !isKeptData(object)) || ownedAs(object, marks) !== null,
  )
  if (!existing) return
  throw new SiloError(
    `NAME_CONFLICT: ${existing.kind} '${existing.name}' already exists and this project did not create it. Inspect it with docker ${existing.kind} inspect ${existing.id}, then remove it or choose another name. silo does not reuse or delete it.`,
    'NAME_CONFLICT',
    { details: { kind: existing.kind, name: existing.name, id: existing.id } },
  )
}

export const ownedObjects = async (
  owner: ProjectOperation,
  context = engineContext(owner),
): Promise<{ object: DockerObject; as: 'project' | 'k3d' | 'image-cache' }[]> => {
  const marks = projectMarks(owner.projectId, owner.current()!.allocation)
  return (await listObjects(context)).flatMap((object) => {
    const as = ownedAs(object, marks)
    return as === null ? [] : [{ object, as }]
  })
}

export const ownedContainers = async (
  owner: ProjectOperation,
  context = engineContext(owner),
): Promise<{ id: string; name: string }[]> =>
  (await ownedObjects(owner, context)).flatMap(({ object }) =>
    object.kind === 'container' ? [{ id: object.id, name: object.name }] : [],
  )

/** A container on a host port outside silo.toml could take another project's port. */
export const assertPublishedPorts = async (owner: ProjectOperation): Promise<void> => {
  const declared = new Set(Object.values(owner.current()!.allocation.state.ports))
  const containers = await inspectContainers(
    (await ownedContainers(owner)).map(({ id }) => id),
    engineContext(owner),
  )
  for (const { name, publishedPorts } of containers) {
    const port = publishedPorts.find((published) => !declared.has(published))
    if (port !== undefined)
      throw new SiloError(
        `PORT_BIND_CONFLICT: ${name} published host port ${port}, which silo.toml does not declare. Declare it under [ports] and use the variable.`,
        'PORT_BIND_CONFLICT',
      )
  }
}
