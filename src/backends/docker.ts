import { z } from 'zod'
import { runCommand, type CommandResult } from '../utils/exec'
import { SiloError } from '../utils/errors'
import type { Engine } from '../core/lease_types'

/** `root` is only the working directory of the tools, so a deleted project folder needs another one. */
type BackendContext = { readonly root: string; readonly signal?: AbortSignal | undefined }
/** Docker at the project's recorded address, whatever DOCKER_HOST and DOCKER_CONTEXT say. */
export type EngineContext = BackendContext & { readonly engine: Engine }

const MAX_OBJECTS = 10_000
const TOOL_TIMEOUT_MS = 5000
const InfoSchema = z.object({ ID: z.string().min(1), OSType: z.literal('linux') })

const unavailable = (message: string): SiloError =>
  new SiloError(`ENGINE_UNAVAILABLE: ${message}`, 'ENGINE_UNAVAILABLE')

const query = async (argv: string[], context: BackendContext): Promise<string> => {
  const result = await runCommand(argv, {
    cwd: context.root,
    timeoutMs: TOOL_TIMEOUT_MS,
    context: argv.slice(0, 3).join(' '),
    stdio: 'pipe',
    ...(context.signal && { signal: context.signal }),
  })
  if (result.exitCode !== 0)
    throw unavailable(
      `${argv.join(' ').slice(0, 200)} failed. ${result.stderr.trim().slice(-1024)}`.trimEnd(),
    )
  return result.stdout
}

const dockerAt = (engine: Engine, ...args: string[]): string[] => [
  'docker',
  '--host',
  engine.endpoint,
  ...args,
]

/** The Docker engine that this shell's settings select, which a start records. */
export const captureEngine = async (context: BackendContext): Promise<Engine> => {
  const endpoint =
    process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT
      ? process.env.DOCKER_HOST
      : (
          await query(
            ['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
            context,
          )
        ).trim()
  if (!endpoint.startsWith('unix:///') || endpoint.length > 4096) {
    throw new SiloError(
      'ENGINE_UNSUPPORTED: silo requires a local Unix-socket Docker endpoint',
      'ENGINE_UNSUPPORTED',
    )
  }
  return {
    endpoint,
    id: InfoSchema.parse(
      JSON.parse(await query(['docker', 'info', '--format', '{{json .}}'], context)),
    ).ID,
  }
}

/** Refuses when another engine now answers at the recorded address. */
export const assertSameEngine = async (context: EngineContext): Promise<void> => {
  const { ID } = InfoSchema.parse(
    JSON.parse(await query(dockerAt(context.engine, 'info', '--format', '{{json .}}'), context)),
  )
  if (ID !== context.engine.id) {
    throw new SiloError(
      `ENGINE_CHANGED: another Docker engine now answers at ${context.engine.endpoint}. silo kept the project's record.`,
      'ENGINE_CHANGED',
    )
  }
}

const KINDS = ['container', 'network', 'volume'] as const
const ObjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** The marks that say whose object this is; empty when it has none. */
  silo: z.string(),
  compose: z.string(),
  cluster: z.string(),
})
export type DockerObject = z.infer<typeof ObjectSchema> & { kind: (typeof KINDS)[number] }

const LABELS = `"silo":{{json (.Label "io.silo.project")}},"compose":{{json (.Label "com.docker.compose.project")}},"cluster":{{json (.Label "k3d.cluster")}}`
const listCommand = (kind: DockerObject['kind']): string[] => {
  switch (kind) {
    case 'container':
      return [
        'container',
        'ls',
        '-a',
        '--no-trunc',
        '--format',
        `{"id":{{json .ID}},"name":{{json .Names}},${LABELS}}`,
      ]
    case 'network':
      return [
        'network',
        'ls',
        '--no-trunc',
        '--format',
        `{"id":{{json .ID}},"name":{{json .Name}},${LABELS}}`,
      ]
    case 'volume':
      return ['volume', 'ls', '--format', `{"id":{{json .Name}},"name":{{json .Name}},${LABELS}}`]
  }
}

/** Everything in the engine, in one query for each kind. */
export const listObjects = async (context: EngineContext): Promise<DockerObject[]> => {
  const objects = (
    await Promise.all(
      KINDS.map(async (kind) => {
        const lines = (await query(dockerAt(context.engine, ...listCommand(kind)), context))
          .split('\n')
          .filter((line) => line.trim() !== '')
        if (lines.length > MAX_OBJECTS) throw unavailable(`more than ${MAX_OBJECTS} ${kind}s`)
        return lines.map((line): DockerObject => ({
          kind,
          ...ObjectSchema.parse(JSON.parse(line)),
        }))
      }),
    )
  ).flat()
  // Every engine has this network, so a listing without it is not the whole truth.
  if (!objects.some((object) => object.kind === 'network' && object.name === 'bridge'))
    throw unavailable("the listing lacks Docker's own bridge network")
  return objects
}

const ContainerSchema = z.object({
  Name: z.string(),
  State: z.object({ Running: z.boolean() }),
  HostConfig: z.object({ NetworkMode: z.string().optional() }),
  NetworkSettings: z.object({
    Ports: z
      .record(z.string(), z.array(z.object({ HostPort: z.string() })).nullable())
      .nullable()
      .optional(),
  }),
})
export type InspectedContainer = {
  name: string
  running: boolean
  hostNetwork: boolean
  publishedPorts: number[]
}

export const inspectContainers = async (
  ids: string[],
  context: EngineContext,
): Promise<InspectedContainer[]> => {
  if (ids.length === 0) return []
  const values = z
    .array(ContainerSchema)
    .length(ids.length)
    .parse(
      JSON.parse(await query(dockerAt(context.engine, 'container', 'inspect', ...ids), context)),
    )
  return values.map((value) => ({
    name: value.Name.replace(/^\//, ''),
    running: value.State.Running,
    hostNetwork: value.HostConfig.NetworkMode === 'host',
    publishedPorts: Object.values(value.NetworkSettings.Ports ?? {}).flatMap((bindings) =>
      (bindings ?? []).map((binding) => Number(binding.HostPort)),
    ),
  }))
}

/** The containers, also stopped ones, that use this volume. */
export const volumeUsers = async (name: string, context: EngineContext): Promise<string[]> =>
  (
    await query(
      dockerAt(
        context.engine,
        'container',
        'ls',
        '-a',
        '--no-trunc',
        '--filter',
        `volume=${name}`,
        '--format',
        '{{.Names}} ({{.ID}})',
      ),
      context,
    )
  )
    .split('\n')
    .filter((line) => line !== '')

/** Its exit status decides nothing: the caller lists again to see what is left. */
export const removeObjects = (
  kind: DockerObject['kind'],
  ids: string[],
  context: EngineContext,
  timeoutMs: number,
): Promise<CommandResult> =>
  runCommand(
    dockerAt(
      context.engine,
      kind,
      'rm',
      ...(kind === 'container' ? ['--force', '--volumes'] : []),
      ...ids,
    ),
    {
      cwd: context.root,
      timeoutMs,
      context: `docker ${kind} rm`,
      stdio: 'pipe',
      ...(context.signal && { signal: context.signal }),
    },
  )
