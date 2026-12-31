import path from 'node:path'
import { loadConfig } from '../core/config'
import { allocateProject, storedConfig } from '../core/allocation'
import {
  buildEnvVars,
  buildSiloProcessEnv,
  refreshEnvAndLockfile,
  writeEnvAndLockfile,
} from '../core/env'
import { problemText, ProjectOperation } from '../core/lease_store'
import { ensureToolsAvailable } from '../utils/validate'
import { janitorBinary } from '../core/janitor'
import { runHooks } from '../hooks/runner'
import { ensureCluster, writeKubeconfig } from '../backends/k3d'
import { advertiseLocalRegistry } from '../backends/registry'
import { inspectContainers } from '../backends/docker'
import { checkPortListeners, type PortCheck } from '../backends/port_listeners'
import {
  assertNothingThere,
  assertPublishedPorts,
  engineContext,
  ownedContainers,
  projectMarks,
} from '../backends/ownership'
import { resolveRegistryAdvertiseSettings } from '../core/registry'
import { SiloError } from '../utils/errors'
import type { Allocation } from '../core/lease_types'
import type { ResolvedConfig } from '../core/types'
import {
  REGISTRY_ADVERTISE_RETRY_BASE_DELAY_MS,
  REGISTRY_ADVERTISE_RETRY_COUNT,
  REGISTRY_ADVERTISE_RETRY_MAX_DELAY_MS,
} from '../core/constants'

export const commandRoot = (config: string): string => path.dirname(path.resolve(config))

const processEnvironment = (owner: ProjectOperation): Record<string, string> => {
  const allocation = owner.current()!.allocation
  return {
    ...buildEnvVars(allocation.state, allocation.urls),
    ...buildSiloProcessEnv({
      state: allocation.state,
      envFilePath: owner.file('env').path,
      projectId: owner.projectId,
      generation: owner.generation,
    }),
  }
}

const advertiseSettings = (owner: ProjectOperation) => {
  const { allocation } = owner.current()!
  return resolveRegistryAdvertiseSettings({
    config: storedConfig(allocation),
    state: allocation.state,
    urls: allocation.urls,
  })
}

/**
 * Starts the project and runs `work` with its environment. The record says
 * that a start began before anything can exist in Docker, and that it ended
 * once `work` returned or failed; a crash or an interrupt leaves it open.
 */
export const withStart = async <T>(
  owner: ProjectOperation,
  onPortCheck: ((check: PortCheck) => void) | undefined,
  work: (env: Record<string, string>) => Promise<T>,
): Promise<T> => {
  const phase = owner.phase()
  if (phase === 'running')
    throw new SiloError(
      'ALREADY_RUNNING: this project already runs. Run silo down first.',
      'ALREADY_RUNNING',
    )
  if (phase === 'cleanup-required')
    throw new SiloError(
      'CLEANUP_REQUIRED: an earlier start or cleanup did not finish. Run silo down, then start again.',
      'CLEANUP_REQUIRED',
    )
  owner.settleLaunches()
  await checkBeforeStart(owner, onPortCheck)
  owner.beginStart()
  try {
    const result = await work(await prepareEnvironment(owner))
    owner.endStart()
    return result
  } catch (error) {
    if (!owner.signal?.aborted) owner.endStart(problemText(error))
    throw error
  }
}

const checkBeforeStart = async (
  owner: ProjectOperation,
  onPortCheck: ((check: PortCheck) => void) | undefined,
): Promise<void> => {
  const { allocation } = owner.current()!
  const config = storedConfig(allocation)
  const tools = ['tilt', 'docker', ...(config.k3d?.enabled ? ['k3d'] : [])]
  if (advertiseSettings(owner)) tools.push('kubectl')
  await ensureToolsAvailable(tools)
  // Install the supervisor before any hook, cluster or registry effect.
  janitorBinary(process.env)
  const { start, cleanup } = allocation.lifecycle
  if (start === null)
    await assertNothingThere(
      projectMarks(owner.projectId, allocation),
      owner.resourceClaims(),
      engineContext(owner),
      cleanup !== null,
    )
  // On macOS the engine runs in a virtual machine and may not report a port that is already taken.
  if (process.platform === 'darwin') {
    const inspect = async (signal = owner.signal) => {
      const context = { ...engineContext(owner), signal }
      return inspectContainers(
        (await ownedContainers(owner, context)).map(({ id }) => id),
        context,
      )
    }
    onPortCheck?.(await checkPortListeners(allocation.state.ports, await inspect(), inspect))
  }
}

const prepareEnvironment = async (owner: ProjectOperation): Promise<Record<string, string>> => {
  const config = storedConfig(owner.current()!.allocation)
  const advertise = advertiseSettings(owner)
  writeEnvAndLockfile(owner)
  const env = processEnvironment(owner)
  await runHooks(owner, { hooks: config.hooks['pre-up'], env, phase: 'pre-up' })
  if (config.k3d?.enabled) {
    await ensureCluster(owner)
    await writeKubeconfig(owner)
  }
  if (advertise) {
    await advertiseLocalRegistry({
      owner,
      registryHost: advertise.host,
      ...(advertise.hostFromContainerRuntime === undefined
        ? {}
        : { registryHostFromContainerRuntime: advertise.hostFromContainerRuntime }),
      ...(advertise.hostFromClusterNetwork === undefined
        ? {}
        : { registryHostFromClusterNetwork: advertise.hostFromClusterNetwork }),
      ...(advertise.help === undefined ? {} : { help: advertise.help }),
      ...(env.KUBECONFIG === undefined ? {} : { kubeconfigPath: env.KUBECONFIG }),
      retry: {
        attempts: REGISTRY_ADVERTISE_RETRY_COUNT,
        baseDelayMs: REGISTRY_ADVERTISE_RETRY_BASE_DELAY_MS,
        maxDelayMs: REGISTRY_ADVERTISE_RETRY_MAX_DELAY_MS,
      },
    })
  }
  await runHooks(owner, { hooks: config.hooks['post-up'], env, phase: 'post-up' })
  await assertPublishedPorts(owner)
  refreshEnvAndLockfile(owner)
  return env
}

export const withAllocation = async <T>(
  name: string | undefined,
  options: {
    config: string
    force: boolean
    profile: string | undefined
    executorEntrypoint?: string
  },
  run: (owner: ProjectOperation, allocation: Allocation) => Promise<T>,
  validateConfig?: (config: ResolvedConfig) => void,
  beforeAllocation?: (owner: ProjectOperation) => Promise<void>,
): Promise<T> => {
  await loadConfig(options.config)
  const owner = await ProjectOperation.open(
    commandRoot(options.config),
    options.executorEntrypoint === undefined
      ? {}
      : { executorEntrypoint: options.executorEntrypoint },
  )
  try {
    await beforeAllocation?.(owner)
    const allocation = await allocateProject(owner, name, options, validateConfig)
    return await run(owner, allocation)
  } finally {
    owner.finish()
  }
}
