import { z } from 'zod'
import { FileTargetSchema } from './file_target'

const PortsSchema = z.record(z.string(), z.number().int().min(1).max(65535))
export const InstanceStateSchema = z.object({
  name: z.string().min(1).max(63),
  profile: z.string().optional(),
  ports: PortsSchema,
  identity: z.object({
    name: z.string(),
    prefix: z.string(),
    composeName: z.string(),
    dockerNetwork: z.string(),
    volumePrefix: z.string(),
    containerPrefix: z.string(),
    hosts: z.record(z.string(), z.string()),
    k3dClusterName: z.string().optional(),
    k3dRegistryName: z.string().optional(),
    kubeconfigPath: z.string().optional(),
  }),
  createdAt: z.string(),
  k3dClusterCreated: z.boolean(),
  tiltPid: z.number().int().positive().optional(),
  tiltStartedAt: z.string().optional(),
})

/**
 * What happened since the last full cleanup. The state is worked out from
 * these facts and the living processes, and is never stored.
 */
const LifecycleSchema = z.object({
  /** The first start since then; `ended` tells whether the latest one ran to its end, successful or not. */
  start: z.object({ at: z.string(), ended: z.boolean() }).nullable(),
  /** The latest cleanup; `k3d` tells whether nothing of the k3d cluster was left. */
  cleanup: z.object({ at: z.string(), ended: z.boolean(), k3d: z.boolean() }).nullable(),
})
export type Lifecycle = z.infer<typeof LifecycleSchema>

export const AllocationSchema = z.object({
  state: InstanceStateSchema,
  configPath: z.string(),
  configSource: z.string().max(1024 * 1024),
  fingerprint: z.string(),
  urls: z.record(z.string(), z.string()),
  k3dArgs: z.array(z.string()).max(1024),
  hostOrder: z.array(z.string()),
  portOrder: z.array(z.string()),
  urlOrder: z.array(z.string()),
  engine: z.object({ endpoint: z.string(), id: z.string() }).nullable(),
  lifecycle: LifecycleSchema,
})
export type Allocation = z.infer<typeof AllocationSchema>
export type Engine = NonNullable<Allocation['engine']>

export const FileReceiptSchema = z.object({
  role: z.enum(['env', 'lock', 'kubeconfig', 'config']),
  target: FileTargetSchema,
  /** Content silo 1.4 wrote without a mark. */
  unmarkedHashes: z.array(z.string()).optional(),
})
export type FileReceipt = z.infer<typeof FileReceiptSchema>

const LaunchBaseSchema = z.object({
  id: z.string(),
  kind: z.string(),
  command: z.array(z.string()).max(1024),
})
const ProcessesSchema = z.object({
  supervisorPid: z.number().int().min(2),
  leaderPid: z.number().int().min(2),
  groupId: z.number().int().min(2),
  /** The computer's boot when these processes started; null when silo 1.4 started them. */
  bootId: z.string(),
})
/** One command silo started: planned, then running, then ended. */
export const LaunchSchema = z.discriminatedUnion('phase', [
  LaunchBaseSchema.extend({ phase: z.literal('planned') }),
  LaunchBaseSchema.extend({ phase: z.literal('running') }).merge(ProcessesSchema),
  /** Without an exit code, nobody recorded how the command ended. */
  LaunchBaseSchema.extend({ phase: z.literal('ended'), exitCode: z.number().int().nullable() }),
])
export type Launch = z.infer<typeof LaunchSchema>
export type RunningLaunch = Extract<Launch, { phase: 'running' }>

export const ExecutorCompletionSchema = z.object({
  projectId: z.string(),
  generation: z.number().int().positive(),
  launchId: z.string(),
  leaderPid: z.number().int().min(2),
  groupId: z.number().int().min(2),
  started: z.boolean(),
  exitCode: z.number().int(),
  completedAt: z.string(),
})
export type ExecutorCompletion = z.infer<typeof ExecutorCompletionSchema>
export type ExecutorContext = Pick<
  ExecutorCompletion,
  'projectId' | 'generation' | 'launchId' | 'leaderPid' | 'groupId'
> & { root: string }

export type Claim = { domain: string; resource: string; prefix?: boolean }
export type LifecyclePhase = 'reserved' | 'running' | 'stopped' | 'retained' | 'cleanup-required'
