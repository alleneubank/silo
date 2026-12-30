import os from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import type { ProjectOperation } from './lease_store'
import { digest } from './lease_store'
import { parseConfig } from './config'
import { buildInstanceState } from './instance'
import { allocatePorts, livePortSpace, type PortAllocationEvent } from './ports'
import { logger, logPortAllocations } from '../utils/logger'
import { generateName, sanitizeName } from './name'
import { applyProfile, resolveAndApplyProfile } from './profile'
import type { FileRole, FileTarget } from './file_target'
import { resourceClaims } from './resource_claims'
import { assertNothingThere, projectMarks } from '../backends/ownership'
import { captureEngine } from '../backends/docker'
import { validateK3dArgs } from '../backends/k3d'
import { SiloError } from '../utils/errors'
import type { Allocation, LifecyclePhase } from './lease_types'
import type { PortConfigValue, ResolvedConfig } from './types'

const MAX_NAME_ATTEMPTS = 32
// Each attempt follows a lost port claim race; no more ports exist than this.
const MAX_PORT_ATTEMPTS = 65535
const MAX_CONFIG_BYTES = 1024 * 1024

export const storedConfig = (allocation: Allocation): ResolvedConfig => {
  const base = parseConfig(allocation.configSource, allocation.configPath)
  return allocation.state.profile ? applyProfile(base, allocation.state.profile) : base
}

const fileTargets = (
  owner: ProjectOperation,
  config: ResolvedConfig,
  allocation: Allocation,
): { role: FileRole; target: FileTarget }[] => {
  const targets: { role: FileRole; target: FileTarget }[] = [
    { role: 'env', target: owner.prepareTarget(owner.root, config.output, 'env') },
    { role: 'lock', target: owner.prepareTarget(owner.root, '.silo.lock', 'lock') },
    {
      role: 'config',
      target: owner.prepareTarget(
        owner.root,
        path.relative(owner.root, config.configPath),
        'config',
      ),
    },
  ]
  if (allocation.state.identity.kubeconfigPath) {
    const base = config.k3d?.kubeconfigPath === undefined ? os.homedir() : owner.root
    const relative =
      config.k3d?.kubeconfigPath ?? path.relative(base, allocation.state.identity.kubeconfigPath)
    targets.push({ role: 'kubeconfig', target: owner.prepareTarget(base, relative, 'kubeconfig') })
  }
  return targets
}

/** Refuses to replace a generation that still owns something. */
export const replacementRefusal = (
  current: { name: string; phase: LifecyclePhase },
  force: boolean,
): SiloError | null => {
  const occupation =
    current.phase === 'running'
      ? 'is running'
      : current.phase === 'retained'
        ? 'still holds resources from its last run'
        : current.phase === 'cleanup-required'
          ? 'needs cleanup'
          : null
  if (!occupation) return null
  return new SiloError(
    force
      ? 'ALREADY_RUNNING: --force works only after silo down has removed everything, with --delete-cluster if there is a cluster. Parallel stacks need separate folders and names.'
      : `ALREADY_RUNNING: instance "${current.name}" ${occupation} and this request changes its name, profile or config. Run silo down first, with --delete-cluster if there is a cluster. Parallel stacks need separate folders and names.`,
    'ALREADY_RUNNING',
  )
}

type Setup = {
  config: ResolvedConfig
  name: string
  profile: string | undefined
  defaultKubeconfigFolder: string
}

/** What a config means for the project: not its text, its other profiles, its slots or the place it was read from. */
const setupMeaning = ({ config, name, profile, defaultKubeconfigFolder }: Setup) => {
  const { version, prefix, output, ports, hosts, urls, hooks, tilt, registry, k3d } = config
  return {
    name,
    profile,
    version,
    prefix,
    output,
    ports,
    hosts,
    urls,
    hooks,
    tilt,
    registry,
    k3d: k3d?.enabled ? k3d : { registry: k3d?.registry },
    kubeconfigFolder:
      k3d?.enabled && k3d.kubeconfigPath === undefined ? defaultKubeconfigFolder : undefined,
  }
}

const recordedSetup = (allocation: Allocation): Setup => ({
  config: storedConfig(allocation),
  name: allocation.state.name,
  profile: allocation.state.profile,
  defaultKubeconfigFolder: path.dirname(allocation.state.identity.kubeconfigPath ?? ''),
})

/** Ignores the order of keys, and treats a missing key as an undefined one. */
const sameSetup = (left: Setup, right: Setup): boolean =>
  Bun.deepEquals(setupMeaning(left), setupMeaning(right))

const requestedPorts = (config: ResolvedConfig): Record<string, PortConfigValue> => ({
  ...config.ports,
  ...(config.k3d?.enabled && config.ports.K3D_API_PORT === undefined
    ? { K3D_API_PORT: 'random' as const }
    : {}),
})

/** The numbers of the ports whose setting stays as it was. */
const keptPorts = (
  allocation: Allocation,
  requested: Record<string, PortConfigValue>,
): Record<string, number> => {
  const before = requestedPorts(storedConfig(allocation))
  return Object.fromEntries(
    Object.entries(allocation.state.ports).filter(
      ([key]) => before[key] !== undefined && before[key] === requested[key],
    ),
  )
}

/** Part of the store's format. Nothing is decided by it. */
const configFingerprint = ({ config, name, profile }: Setup, configSource: string): string =>
  digest(
    JSON.stringify({
      configSource,
      name,
      profile: profile ?? null,
      home: config.k3d?.enabled && config.k3d.kubeconfigPath === undefined ? os.homedir() : null,
    }),
  )

/** The only allocation path used by env, up and ci. Probes never confer authority. */
export const allocateProject = async (
  owner: ProjectOperation,
  nameArg: string | undefined,
  options: {
    config: string
    force: boolean
    profile: string | undefined
  },
  validateConfig?: (config: ResolvedConfig) => void,
): Promise<Allocation> => {
  const configPath = path.join(owner.root, path.basename(path.resolve(options.config)))
  const bytes = readFileSync(configPath)
  if (bytes.byteLength > MAX_CONFIG_BYTES)
    throw new SiloError('silo.toml exceeds 1 MiB', 'INVALID_CONFIG')
  const configSource = bytes.toString('utf8')
  const baseConfig = parseConfig(configSource, configPath)
  const current = owner.current()
  const storedProfile = current?.allocation.state.profile
  const { config, profileName } = resolveAndApplyProfile({
    baseConfig,
    requested: options.profile,
    stored: options.force ? undefined : storedProfile,
  })
  if (storedProfile !== undefined && profileName === undefined)
    logger.info('Cleared profile, using base config')
  if (Object.keys(config.ports).length === 0)
    throw new SiloError(
      'INVALID_CONFIG: ports must define at least one entry for env, up and ci',
      'INVALID_CONFIG',
    )
  validateConfig?.(config)
  const name = nameArg
    ? sanitizeName(nameArg)
    : (current?.allocation.state.name ?? generateName(owner.root, 0))
  const setup: Setup = {
    config,
    name,
    profile: profileName,
    defaultKubeconfigFolder: path.join(os.homedir(), '.kube'),
  }
  const engine = await captureEngine(owner)
  if (current) {
    const recorded = current.allocation.engine
    if (recorded?.id !== engine.id || recorded.endpoint !== engine.endpoint) {
      if (current.allocation.lifecycle.start) {
        throw new SiloError(
          `ENGINE_CHANGED: this project started in the Docker engine at ${recorded?.endpoint}, and this shell selects another one. Run silo down first. If that engine no longer exists, run silo down --clean --without-docker.`,
          'ENGINE_CHANGED',
        )
      }
      owner.recordEngine(engine)
    }
    if (!options.force && sameSetup(setup, recordedSetup(current.allocation)))
      return owner.current()!.allocation
    const refusal = replacementRefusal(
      { name: current.allocation.state.name, phase: owner.phase() },
      options.force,
    )
    if (refusal) throw refusal
  }
  const portsConfig = requestedPorts(config)
  const kept = current && !options.force ? keptPorts(current.allocation, portsConfig) : {}
  const generated = nameArg === undefined && current === null
  let chosenName = name
  const space = livePortSpace()
  for (let nameAttempt = 0; nameAttempt < MAX_NAME_ATTEMPTS; nameAttempt++) {
    for (let portAttempt = 0; portAttempt < MAX_PORT_ATTEMPTS; portAttempt++) {
      const events: PortAllocationEvent[] = []
      const ports = await allocatePorts({
        ports: portsConfig,
        order: Object.keys(portsConfig),
        kept,
        space,
        excludedPorts: owner.excludedPorts(),
        onEvent: (event) => events.push(event),
      })
      const rendered = buildInstanceState({ config, name: chosenName, profile: profileName, ports })
      // Under the same Compose name, the volumes an earlier cleanup kept are still this project's data.
      const cleanup =
        current?.allocation.state.identity.composeName === rendered.state.identity.composeName
          ? current.allocation.lifecycle.cleanup
          : null
      const allocation: Allocation = {
        ...rendered,
        configPath,
        configSource,
        fingerprint: configFingerprint({ ...setup, name: chosenName }, configSource),
        engine,
        lifecycle: { start: null, cleanup },
      }
      validateK3dArgs(allocation.k3dArgs, allocation.state.ports)
      const claims = resourceClaims(allocation.state, config)
      try {
        await assertNothingThere(
          projectMarks(owner.projectId, allocation),
          claims,
          { root: owner.root, signal: owner.signal, engine },
          cleanup !== null,
        )
        const targets = fileTargets(owner, config, allocation)
        owner.allocate(allocation, claims, targets)
        if (current && !options.force)
          logger.info(
            'Applied the changed name, profile or silo.toml. Ports with an unchanged setting keep their numbers while they are free.',
          )
        logPortAllocations(events)
        return allocation
      } catch (error) {
        if (error instanceof SiloError && error.code === 'PORT_CLAIM_CONFLICT') continue
        if (generated && error instanceof SiloError && error.code === 'NAME_CONFLICT') break
        throw error
      }
    }
    if (!generated) throw new SiloError('Port claim search exhausted', 'PORTS_EXHAUSTED')
    chosenName = generateName(owner.root, nameAttempt + 1)
  }
  throw new SiloError('Generated name search exhausted; choose an explicit name', 'NAME_CONFLICT')
}
