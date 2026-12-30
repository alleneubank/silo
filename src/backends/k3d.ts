import { runCommand } from '../utils/exec'
import { SiloError } from '../utils/errors'
import { K3D_CREATE_TIMEOUT_MS, K3D_LIST_TIMEOUT_MS } from '../core/constants'
import type { ProjectOperation } from '../core/lease_store'
import { runOwnedCommand } from '../core/owned_command'
import { markKubeconfig } from '../core/generated_file'
import { imageCacheName, ownedObjects } from './ownership'

const CONTROL_FLAGS = new Set([
  '--config',
  '-c',
  '--network',
  '--registry-create',
  '--api-port',
  '--runtime-label',
  '--kubeconfig-update-default',
  '--kubeconfig-switch-context',
  '--token',
  '--no-rollback',
])

/** User args may tune the cluster, but cannot replace its identity, file or port claims. */
export const validateK3dArgs = (args: string[], ports: Record<string, number>): void => {
  const declared = new Set(Object.values(ports))
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    const flag = arg.split('=', 1)[0]!
    if (CONTROL_FLAGS.has(flag))
      throw new SiloError(
        `INVALID_CONFIG: silo owns k3d ${flag}; remove it from k3d.args`,
        'INVALID_CONFIG',
      )
    if (flag === '--port' || flag === '-p') {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[++index]
      const mapping =
        /^(?:(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::\]|\[::1\]):)?(\d+):(\d+)(?:\/(?:tcp|udp))?(?:@[A-Za-z0-9_:;,.*-]+)?$/.exec(
          value ?? '',
        )
      const hostPort = Number(mapping?.[1])
      const containerPort = Number(mapping?.[2])
      if (!mapping || !declared.has(hostPort) || containerPort < 1 || containerPort > 65535) {
        throw new SiloError(
          `INVALID_CONFIG: k3d port mapping must publish a declared allocated host port: ${value ?? 'missing value'}`,
          'INVALID_CONFIG',
        )
      }
    }
  }
}

export const stripDebugOutput = (output: string): string =>
  output
    .split('\n')
    .filter((line) => {
      // oxlint-disable-next-line no-control-regex -- intentionally matching ANSI escapes
      const ansi = /\x1b\[[0-9;]*[a-zA-Z]/
      return !ansi.test(line) && !/^(DEBU|INFO|WARN|ERRO)\[/.test(line)
    })
    .join('\n')

/** Creates the cluster, or keeps the one an earlier start finished creating. */
export const ensureCluster = async (owner: ProjectOperation): Promise<void> => {
  const { allocation } = owner.current()!
  const cluster = allocation.state.identity.k3dClusterName
  if (!cluster) return
  const existing = (await ownedObjects(owner)).filter(({ as }) => as !== 'project')
  if (existing.length > 0) {
    if (
      allocation.state.k3dClusterCreated &&
      existing.some(({ object }) => object.name === `k3d-${cluster}-server-0`)
    )
      return
    throw new SiloError(
      `CLEANUP_REQUIRED: the k3d cluster ${cluster} is incomplete. Run silo down --delete-cluster, then start again.`,
      'CLEANUP_REQUIRED',
    )
  }
  const run = (command: string[], kind: string) =>
    runOwnedCommand(owner, command, { kind, timeoutMs: K3D_CREATE_TIMEOUT_MS })
  const labels = [
    '--label',
    `io.silo.project=${owner.projectId}`,
    '--label',
    `k3d.cluster=${cluster}`,
  ]
  await run(['docker', 'network', 'create', ...labels, `k3d-${cluster}`], 'k3d-network-create')
  await run(
    ['docker', 'volume', 'create', ...labels, imageCacheName(cluster)],
    'k3d-image-cache-create',
  )
  const command = [
    'k3d',
    'cluster',
    'create',
    cluster,
    '--no-rollback',
    '--kubeconfig-update-default=false',
    '--kubeconfig-switch-context=false',
    '--network',
    `k3d-${cluster}`,
    '--api-port',
    `127.0.0.1:${allocation.state.ports.K3D_API_PORT}`,
    '--runtime-label',
    `io.silo.project=${owner.projectId}@all`,
  ]
  if (allocation.state.identity.k3dRegistryName)
    command.push('--registry-create', allocation.state.identity.k3dRegistryName)
  command.push(...allocation.k3dArgs)
  await run(command, 'k3d-cluster-create')
  owner.recordClusterCreated()
}

export const writeKubeconfig = async (owner: ProjectOperation): Promise<void> => {
  const allocation = owner.current()?.allocation
  const cluster = allocation?.state.identity.k3dClusterName
  if (!cluster || !allocation.state.identity.kubeconfigPath) return
  const result = await runCommand(['k3d', 'kubeconfig', 'get', cluster], {
    cwd: owner.root,
    timeoutMs: K3D_LIST_TIMEOUT_MS,
    context: 'owned kubeconfig read',
    stdio: 'pipe',
  })
  if (result.exitCode !== 0)
    throw new SiloError(
      'KUBECONFIG_FAILED: could not read owned cluster kubeconfig',
      'KUBECONFIG_FAILED',
    )
  owner.file('kubeconfig').publish(markKubeconfig(stripDebugOutput(result.stdout)))
}
