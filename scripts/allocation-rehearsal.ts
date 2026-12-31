/**
 * Drives a built silo against real Docker, Tilt and k3d, and kills it at bad
 * moments. It runs only in a disposable account, or against a trial build,
 * whose account is a folder (`--account .trial/account`).
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { Database } from 'bun:sqlite'
import { z } from 'zod'
import { accountHome as nativeAccountHome } from '../src/core/allocation_domain'
import {
  HOOK_TIMEOUT_MS,
  K3D_CREATE_TIMEOUT_MS,
  K3D_DELETE_TIMEOUT_MS,
} from '../src/core/constants'

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    root: { type: 'string' },
    silo: { type: 'string' },
    account: { type: 'string' },
    suite: { type: 'string', default: 'all' },
    old: { type: 'string' },
    legacy09: { type: 'string' },
    legacy05: { type: 'string' },
  },
  strict: true,
})
assert(
  values.root && values.silo,
  'Usage: bun scripts/allocation-rehearsal.ts --root <scratch folder> --silo <built cli.js> [--account <account folder of a trial build>] [--suite <name>|all] [--old <1.4.x cli.js>] [--legacy09 <0.9.0 cli.js> --legacy05 <0.5.9 cli.js>]',
)
if (!values.account) {
  assert.equal(
    readFileSync(path.join(nativeAccountHome(), '.silo-rehearsal-account'), 'utf8').trim(),
    'disposable silo rehearsal account',
    'Refusing a real account: create the marker only inside a disposable OS account',
  )
}
const account = path.resolve(values.account ?? nativeAccountHome())
const store = path.join(account, '.silo/leases.sqlite')
const cli = path.resolve(values.silo)
mkdirSync(values.root, { recursive: true })
const root = realpathSync(mkdtempSync(path.join(path.resolve(values.root), 'rehearsal-')))
const run = path.basename(root).slice(-6).toLowerCase()

const baseEnv: Record<string, string | undefined> = { ...process.env, CI: 'false' }
for (const name of Object.keys(baseEnv))
  if (
    /^(COMPOSE_|K3D_|(SILO_PORT_REGISTRY_DIR|SILO_PROFILE|TILT_PORT|GITHUB_ENV|GITHUB_ACTIONS)$)/.test(
      name,
    )
  )
    delete baseEnv[name]
const log = (event: Record<string, unknown>): void => {
  const line = JSON.stringify(event)
  console.log(line)
  appendFileSync(path.join(root, 'events.jsonl'), line + '\n')
}
const passed = (scenario: string): void => log({ scenario, pass: true })

// Outlasts silo's own limits on hooks and k3d, so silo reports its own error first.
const COMMAND_TIMEOUT_MS =
  Math.max(HOOK_TIMEOUT_MS, K3D_CREATE_TIMEOUT_MS, K3D_DELETE_TIMEOUT_MS) + 120_000
const processes = new Set<Bun.Subprocess>()
let commandNumber = 0
const command = async (cwd: string, argv: string[], env = baseEnv) => {
  const id = ++commandNumber
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    detached: true,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: COMMAND_TIMEOUT_MS,
  })
  processes.add(proc)
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  processes.delete(proc)
  writeFileSync(
    path.join(root, `${id}.log`),
    `${argv.join(' ')}\nin ${cwd}\nexit ${code}\n--- stdout\n${stdout}\n--- stderr\n${stderr}`,
  )
  return { stdout, stderr, code }
}
const docker = async (...argv: string[]): Promise<string> => {
  const { stdout, stderr, code } = await command(root, ['docker', ...argv])
  assert.equal(code, 0, stderr)
  return stdout.trim()
}

const LaunchSchema = z
  .object({
    kind: z.string(),
    phase: z.string(),
    supervisorPid: z.number().nullish(),
    groupId: z.number().nullish(),
  })
  .passthrough()
const ProjectSchema = z
  .object({
    projectId: z.string(),
    generation: z.number(),
    phase: z.string().nullable(),
    problem: z.string().nullish(),
    launches: z.array(LaunchSchema),
    claims: z.array(z.unknown()),
    allocation: z
      .object({
        state: z
          .object({
            name: z.string(),
            profile: z.string().optional(),
            ports: z.record(z.string(), z.number()),
          })
          .passthrough(),
      })
      .passthrough()
      .nullable(),
  })
  .passthrough()
const ResultSchema = z
  .object({
    code: z.string().optional(),
    message: z.string().optional(),
    changed: z.boolean().optional(),
    project: ProjectSchema.nullish(),
    found: z.array(z.object({ path: z.string() }).passthrough()).optional(),
    pruned: z.array(z.object({ projectId: z.string() }).passthrough()).optional(),
    failed: z.array(z.unknown()).optional(),
  })
  .passthrough()
type Client = { cli?: string; env?: Record<string, string | undefined> }
const attempt = async (
  cwd: string,
  args: string[],
  { cli: client = cli, env = baseEnv }: Client = {},
) => {
  const { code, stdout, stderr } = await command(
    cwd,
    [process.execPath, client, ...args, '--json'],
    env,
  )
  return { code, stderr, result: ResultSchema.parse(JSON.parse(stdout)) }
}
const silo = async (cwd: string, args: string[], client?: Client) => {
  const { code, stderr, result } = await attempt(cwd, args, client)
  assert.equal(
    code,
    0,
    `silo ${args.join(' ')}: ${JSON.stringify(result).slice(0, 2000)}\n${stderr}`,
  )
  return result
}
const refused = async (cwd: string, args: string[], expected: string, client?: Client) => {
  const { code, result } = await attempt(cwd, args, client)
  assert.notEqual(code, 0, `silo ${args.join(' ')} must refuse with ${expected}`)
  assert.equal(result.code, expected, result.message)
  return result
}
const state = async (cwd: string) => {
  const { project } = await silo(cwd, ['status'])
  assert(project?.allocation, `${cwd} has no allocation`)
  return { ...project, ports: project.allocation.state.ports }
}
const until = async (
  description: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 60_000,
  everyMs = 50,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    assert(Date.now() < deadline, `Timed out: ${description}`)
    await Bun.sleep(everyMs)
  }
}
const body = async (port: number): Promise<string | null> => {
  try {
    return await (
      await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500) })
    ).text()
  } catch {
    return null
  }
}
const groupGone = (groupId: number): boolean => {
  try {
    process.kill(-groupId, 0)
    return false
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return true
    throw error
  }
}
const digest = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
const snapshot = (target: string): string => {
  const walk = (entry: string): unknown =>
    statSync(entry).isDirectory()
      ? readdirSync(entry)
          .sort()
          .map((name) => [name, walk(path.join(entry, name))])
      : digest(entry)
  return existsSync(target) ? JSON.stringify(walk(target)) : 'absent'
}

type Stack = 'nothing' | 'compose' | 'k3d'
const projects: { directory: string; compose: string }[] = []
const nameOf = (label: string): string => `r${run}-${label}`
const composeOf = (label: string): string => `localnet-${nameOf(label)}`
/** Every project asks for the same ports, so each start also tests that silo hands out different ones. */
const project = (label: string, stack: Stack, extra = ''): string => {
  const directory = path.join(root, label)
  mkdirSync(directory, { recursive: true })
  projects.push({ directory, compose: composeOf(label) })
  const k3d = stack === 'k3d' ? '[k3d]\nenabled = true\nkubeconfigPath = ".kube/config"\n' : ''
  writeFileSync(
    path.join(directory, 'silo.toml'),
    `version = 1\n${extra}\n[ports]\nAPP_PORT = 28127\nTILT_PORT = 28128\n[hosts]\nAPP_HOST = "\${name}.localhost"\n${k3d}[profiles.alternative.ports]\nAPP_PORT = 28129\n`,
  )
  if (stack === 'nothing')
    writeFileSync(path.join(directory, 'Tiltfile'), "local_resource('proof', cmd='true')\n")
  else {
    writeFileSync(
      path.join(directory, 'Tiltfile'),
      "allow_k8s_contexts(k8s_context())\ndocker_compose('compose.yaml', project_name=os.getenv('COMPOSE_PROJECT_NAME'))\n",
    )
    // Redis's image declares an anonymous volume at /data; `kept` is a named one.
    writeFileSync(
      path.join(directory, 'compose.yaml'),
      'services:\n  web:\n    image: redis:7-alpine\n    ports: ["${APP_PORT}:6379"]\n    volumes: ["kept:/kept"]\nvolumes:\n  kept:\n',
    )
  }
  return directory
}

/** Silo 1.4 knows only labelled objects, and its --clean refuses while a named volume is left. */
const labelForOldSilo = (directory: string): void => {
  const labels =
    '    labels: { io.silo.project: "${SILO_PROJECT_ID}", io.silo.generation: "${SILO_GENERATION}" }\n'
  writeFileSync(
    path.join(directory, 'compose.yaml'),
    `services:\n  web:\n    image: redis:7-alpine\n    ports: ["\${APP_PORT}:6379"]\n${labels}networks:\n  default:\n${labels}`,
  )
}

/** Everything in Docker whose name contains this text, one `kind/name` per entry. */
const objects = async (text: string): Promise<string[]> => {
  const [containers, networks, volumes] = await Promise.all([
    docker('container', 'ls', '--all', '--no-trunc', '--format', 'container/{{.Names}}'),
    docker('network', 'ls', '--format', 'network/{{.Name}}'),
    docker('volume', 'ls', '--format', 'volume/{{.Name}}'),
  ])
  return [containers, networks, volumes]
    .join('\n')
    .split('\n')
    .filter((name) => name.includes(text))
    .sort()
}

const foreign: { kind: string; id: string; inspected: string }[] = []
const InspectedSchema = z.array(
  z
    .object({ Mounts: z.array(z.object({ Destination: z.string() }).passthrough()).optional() })
    .passthrough(),
)
/** Docker lists a container's mounts in any order. */
const inspectForeign = async (kind: string, id: string): Promise<string> =>
  JSON.stringify(
    InspectedSchema.parse(JSON.parse(await docker(kind, 'inspect', id))).map(
      ({ Mounts, ...rest }) => ({
        ...rest,
        Mounts: Mounts?.sort((a, b) => a.Destination.localeCompare(b.Destination)),
      }),
    ),
    null,
    2,
  )
const addForeign = async (
  kind: 'container' | 'network' | 'volume',
  name: string,
  ...options: string[]
): Promise<void> => {
  const id =
    kind === 'container'
      ? await docker('container', 'create', '--name', name, ...options, 'redis:7-alpine')
      : await docker(kind, 'create', ...options, name)
  foreign.push({ kind, id, inspected: await inspectForeign(kind, id) })
}
/** Somebody else's objects whose names begin with this project's. */
const addNeighbours = async (label: string): Promise<void> => {
  const theirs = `${composeOf(label)}2`
  const compose = ['--label', `com.docker.compose.project=${theirs}`]
  // A Docker engine has few address ranges; a full one breaks other projects.
  await addForeign(
    'network',
    `${theirs}_default`,
    '--subnet',
    `10.213.${foreign.length}.0/29`,
    ...compose,
  )
  await addForeign('container', `${theirs}-web-1`, ...compose)
  await addForeign('container', `k3d-${theirs}-server-0`, '--label', `k3d.cluster=${theirs}`)
  await addForeign('volume', `${theirs}_kept`, ...compose)
}
const assertForeignUntouched = async (): Promise<void> => {
  for (const { kind, id, inspected } of foreign)
    assert.equal(
      await inspectForeign(kind, id),
      inspected,
      `${kind} ${id} of somebody else changed`,
    )
}
/** Nothing of the project is left, except its named volume. */
const assertClean = async (label: string): Promise<void> => {
  const left = (await objects(nameOf(label))).filter((name) => !name.includes(`${nameOf(label)}2`))
  assert.deepEqual(
    left.filter((name) => name !== `volume/${composeOf(label)}_kept`),
    [],
  )
}

const start = (directory: string, name: string, client = cli, env = baseEnv): Bun.Subprocess => {
  const output = Bun.file(path.join(root, `up-${name}-${++commandNumber}.log`))
  const proc = Bun.spawn([process.execPath, client, 'up', name], {
    cwd: directory,
    env,
    detached: true,
    stdin: 'ignore',
    stdout: output,
    stderr: output,
  })
  processes.add(proc)
  return proc
}
/** Reads the store itself, because a silo command would take longer than the stage it waits for. */
/** For changes no command makes. Waits, because a running silo may write at the same time. */
const writableStore = (): Database => {
  const db = new Database(store)
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

const runningLaunch = (
  directory: string,
  kind: string,
): z.infer<typeof LaunchSchema> | undefined => {
  if (!existsSync(store)) return undefined
  const db = new Database(store, { readonly: true })
  try {
    db.exec('PRAGMA busy_timeout = 2000')
    const rows = db
      .query<{ receipt: string }, [string]>(
        'SELECT launches.receipt FROM launches JOIN projects ON projects.id = launches.project_id WHERE projects.root = ? AND projects.retired = 0',
      )
      .all(directory)
    return rows
      .map(({ receipt }) => LaunchSchema.parse(JSON.parse(receipt)))
      .find((launch) => launch.kind === kind && ['running', 'granted'].includes(launch.phase))
  } finally {
    db.close()
  }
}
const composeRuns = async (label: string): Promise<boolean> =>
  (await docker(
    'ps',
    '--format',
    '{{.Names}}',
    '--filter',
    `label=com.docker.compose.project=${composeOf(label)}`,
  )) !== ''

const live = async (): Promise<void> => {
  const a = project('a', 'nothing'),
    b = project('b', 'nothing')
  await Promise.all([silo(a, ['env', nameOf('a')]), silo(b, ['env', nameOf('b')])])
  const beforeB = await state(b)
  assert.equal(
    new Set([...Object.values((await state(a)).ports), ...Object.values(beforeB.ports)]).size,
    4,
  )

  const { ports, claims } = await state(a)
  const squatter = Bun.serve({
    hostname: '127.0.0.1',
    port: ports.TILT_PORT!,
    fetch: () => new Response('somebody else'),
  })
  try {
    await refused(a, ['ci', '--timeout=10s'], 'PORT_BIND_CONFLICT')
    assert.deepEqual((await state(a)).claims, claims)
    await silo(a, ['down', '--clean'])
    assert.equal(await body(ports.TILT_PORT!), 'somebody else')
  } finally {
    await squatter.stop(true)
  }
  assert.deepEqual(await state(b), beforeB)
  passed('a foreign program on a port fails the start, not the cleanup')

  const server = path.join(root, 'server.ts')
  writeFileSync(
    server,
    "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.APP_PORT), fetch: () => new Response(process.env.WORKSPACE_NAME) });\n",
  )
  for (const directory of [a, b])
    writeFileSync(
      path.join(directory, 'Tiltfile'),
      `local_resource('identity', serve_cmd=['bun', ${JSON.stringify(server)}])\n`,
    )
  await silo(a, ['env', nameOf('a')])
  const ofA = await state(a)
  const [upA, upB] = [start(a, nameOf('a')), start(b, nameOf('b'))]
  await until(
    'both services answer',
    async () =>
      (await body(ofA.ports.APP_PORT!)) === nameOf('a') &&
      (await body(beforeB.ports.APP_PORT!)) === nameOf('b'),
  )
  assert.equal((await silo(a, ['up'])).changed, false)
  await refused(a, ['up', '--force'], 'ALREADY_RUNNING')
  await refused(a, ['env', '--profile', 'alternative', '--force'], 'ALREADY_RUNNING')
  upA.kill('SIGKILL')
  await until(
    'the supervisor stops A after its silo died',
    async () => (await body(ofA.ports.APP_PORT!)) === null,
  )
  await silo(a, ['down', '--clean'])
  assert.equal(await body(beforeB.ports.APP_PORT!), nameOf('b'))
  upB.kill('SIGTERM')
  await upB.exited
  writeFileSync(path.join(b, 'Tiltfile'), "fail('a broken Tiltfile')\n")
  await silo(b, ['down'])
  await silo(b, ['env', '--profile', 'alternative'])
  assert.equal((await state(b)).allocation?.state.profile, 'alternative')
  await silo(b, ['down', '--clean'])
  passed('two stacks run side by side; one dies and is cleaned while the other answers')
}

const files = async (): Promise<void> => {
  const directory = project('files', 'nothing')
  await silo(directory, ['env', nameOf('files')])
  const { ports, projectId } = await state(directory)
  const env = path.join(directory, '.localnet.env'),
    lock = path.join(directory, '.silo.lock')
  const content = readFileSync(env, 'utf8')
  for (const file of [env, lock]) rmSync(file)
  await silo(directory, ['env'])
  assert.deepEqual((await state(directory)).ports, ports)
  assert.equal(readFileSync(env, 'utf8'), content)
  appendFileSync(env, 'EDITED=1\n')
  await silo(directory, ['env'])
  assert.equal(readFileSync(env, 'utf8'), content)
  writeFileSync(env, 'SOMEBODY=else\n')
  await refused(directory, ['env'], 'PATH_CONFLICT')
  assert.equal(readFileSync(env, 'utf8'), 'SOMEBODY=else\n')
  await silo(directory, ['down', '--clean'])
  assert.equal(readFileSync(env, 'utf8'), 'SOMEBODY=else\n')
  rmSync(env)
  passed("deleted and edited files are written again; somebody else's file stays")

  await silo(directory, ['env', nameOf('files')])
  for (const file of [env, lock]) rmSync(file)
  await silo(directory, ['down', '--clean'])
  assert.notEqual((await silo(directory, ['env', nameOf('files')])).project?.projectId, projectId)
  const link = path.join(root, 'link')
  symlinkSync(directory, link)
  assert.equal((await state(link)).projectId, (await state(directory)).projectId)
  await silo(directory, ['down', '--clean'])
  for (const [label, alias] of [
    ['CaseRoot', 'caseroot'],
    ['Caf\u00e9', 'Cafe\u0301'],
  ] as const) {
    const original = project(label, 'nothing'),
      alternate = path.join(root, alias)
    await silo(original, ['env', nameOf(`alias${label.length}`)])
    if (existsSync(alternate))
      assert.equal((await state(alternate)).projectId, (await state(original)).projectId)
    else {
      project(alias, 'nothing')
      await silo(alternate, ['env', nameOf(`other${label.length}`)])
      assert.notEqual((await state(alternate)).projectId, (await state(original)).projectId)
      await silo(alternate, ['down', '--clean'])
    }
    await silo(original, ['down', '--clean'])
  }
  passed('a symbolic link, and another spelling where the disk ignores it, is the same project')
}

const cluster = async (): Promise<void> => {
  const directory = project('cluster', 'k3d'),
    name = nameOf('cluster'),
    server = `k3d-${composeOf('cluster')}-server-0`
  await addNeighbours('cluster')
  await silo(directory, ['ci', name, '--timeout=120s'])
  assert(await composeRuns('cluster'))
  const { ports } = await state(directory)
  const serverId = await docker('container', 'inspect', '--format', '{{.Id}}', server)

  const copy = path.join(root, 'copy')
  cpSync(directory, copy, { recursive: true })
  projects.push({ directory: copy, compose: composeOf('copy') })
  await silo(copy, ['env', nameOf('copy'), '--force'])
  const copied = await state(copy)
  assert(
    !existsSync(path.join(copy, '.kube/config')) &&
      existsSync(path.join(directory, '.kube/config')),
  )
  assert(!Object.values(copied.ports).some((port) => Object.values(ports).includes(port)))
  await silo(copy, ['down', '--clean'])
  assert(await composeRuns('cluster'))
  passed(
    'a copied folder with a kubeconfig gets its own ports, and its cleanup leaves the original running',
  )

  await silo(directory, ['down'])
  assert(!(await composeRuns('cluster')))
  assert.match(
    (await refused(directory, ['down', '--clean'], 'CLEANUP_REQUIRED')).message!,
    /--delete-cluster --clean/,
  )
  await silo(directory, ['ci', '--timeout=120s'])
  assert.equal(await docker('container', 'inspect', '--format', '{{.Id}}', server), serverId)
  assert.deepEqual((await state(directory)).ports, ports)
  passed('down keeps the cluster and the next start uses it')

  await addForeign(
    'container',
    `borrower-${run}`,
    '--volume',
    `k3d-${composeOf('cluster')}-images:/borrowed`,
  )
  assert.match(
    (await refused(directory, ['down', '--delete-cluster', '--clean'], 'CLEANUP_REQUIRED'))
      .message!,
    new RegExp(`borrower-${run}`),
  )
  assert.equal((await state(directory)).phase, 'cleanup-required')
  assert((await objects(nameOf('cluster'))).includes(`volume/k3d-${composeOf('cluster')}-images`))
  await assertForeignUntouched()
  const borrower = foreign.pop()!
  await docker('container', 'rm', borrower.id)
  await silo(directory, ['down', '--delete-cluster', '--clean'])
  await assertClean('cluster')
  await assertForeignUntouched()
  passed('an image cache in use elsewhere stays with the record until it is free')
}

const taken = async (): Promise<void> => {
  const directory = project('taken', 'compose')
  await silo(directory, ['env', nameOf('taken')])
  await addForeign(
    'container',
    `their-own-name-${run}`,
    '--label',
    `com.docker.compose.project=${composeOf('taken')}`,
  )
  assert.match(
    (await refused(directory, ['ci', '--timeout=60s'], 'NAME_CONFLICT')).message!,
    new RegExp(`their-own-name-${run}`),
  )
  await silo(directory, ['down', '--clean'])
  await assertForeignUntouched()
  passed(
    'a name that a foreign Compose project uses is refused, and cleanup leaves that project alone',
  )
}

const crash = async (): Promise<void> => {
  await addNeighbours('crash')
  // Docker creates a network or a volume in milliseconds. This one does the same, then stays long enough to be killed.
  const slow = path.join(root, 'slow-docker'),
    real = Bun.which('docker')
  assert(real)
  mkdirSync(slow)
  writeFileSync(
    path.join(slow, 'docker'),
    `#!/bin/sh\ncase "$1 $2" in\n  "network create"|"volume create") "${real}" "$@" || exit $?; sleep 3;;\n  *) exec "${real}" "$@";;\nesac\n`,
    { mode: 0o755 },
  )
  const env = { ...baseEnv, PATH: `${slow}:${process.env.PATH}` }
  for (const stage of [
    'k3d-network-create',
    'k3d-image-cache-create',
    'k3d-cluster-create',
    'tilt-up',
  ])
    for (const both of [false, true]) {
      const directory = existsSync(path.join(root, 'crash'))
        ? path.join(root, 'crash')
        : project('crash', 'k3d')
      const proc = start(directory, nameOf('crash'), cli, env)
      let launch: z.infer<typeof LaunchSchema> | undefined
      await until(
        `${stage} runs`,
        () => {
          assert.equal(proc.exitCode, null, 'silo up ended early')
          return (launch = runningLaunch(directory, stage)) !== undefined
        },
        180_000,
        2,
      )
      if (stage === 'tilt-up') await until('Compose runs', () => composeRuns('crash'))
      if (both) process.kill(launch!.supervisorPid!, 'SIGKILL')
      proc.kill('SIGKILL')
      await proc.exited
      processes.delete(proc)
      await silo(directory, ['down', '--delete-cluster', '--clean'])
      assert(groupGone(launch!.groupId!), 'a process of the crashed start still lives')
      await assertClean('crash')
      await assertForeignUntouched()
      passed(`kill -9 of silo${both ? ' and its supervisor' : ''} during ${stage}`)
    }
}

const interrupted = async (): Promise<void> => {
  await addNeighbours('interrupted')
  const directory = project('interrupted', 'k3d')
  for (const delayMs of [150, 500, 1200]) {
    await silo(directory, ['ci', nameOf('interrupted'), '--timeout=120s'])
    const down = Bun.spawn([process.execPath, cli, 'down', '--delete-cluster', '--clean'], {
      cwd: directory,
      env: baseEnv,
      detached: true,
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
    })
    await Bun.sleep(delayMs)
    down.kill('SIGKILL')
    await down.exited
    const left = (await objects(nameOf('interrupted'))).filter(
      (name) => !name.includes(`${nameOf('interrupted')}2`),
    ).length
    log({ cleanupKilledAfterMs: delayMs, exitCode: down.exitCode, objectsLeft: left })
    await silo(directory, ['down', '--delete-cluster', '--clean'])
    await assertClean('interrupted')
    await assertForeignUntouched()
  }
  passed('a cleanup killed midway finishes when it runs again')
}

const gone = async (): Promise<void> => {
  await addNeighbours('gone')
  const live = project('stays', 'compose')
  await silo(live, ['ci', nameOf('stays'), '--timeout=60s'])
  for (const way of ['release', 'prune'] as const) {
    const directory = existsSync(path.join(root, 'gone'))
      ? path.join(root, 'gone')
      : project('gone', 'k3d')
    await silo(directory, ['ci', nameOf('gone'), '--timeout=120s'])
    const { projectId } = await state(directory)
    rmSync(directory, { recursive: true })
    if (way === 'release') await silo(root, ['release', projectId])
    else {
      const db = writableStore()
      try {
        db.query(
          'INSERT INTO projects (id, root, digest, physical_root, retired) SELECT ?, root, digest, physical_root, 1 FROM projects WHERE root = ?',
        ).run(`retired-${run}`, live)
      } finally {
        db.close()
      }
      const pruned = (await silo(root, ['prune'])).pruned!.map((project) => project.projectId)
      assert(pruned.includes(projectId) && pruned.includes(`retired-${run}`))
    }
    await assertClean('gone')
    await assertForeignUntouched()
    assert(await composeRuns('stays'))
  }
  await silo(live, ['down', '--clean'])
  passed("release and prune clean up a deleted folder's stack and leave a live project alone")
}

/** Points a project at another engine in the store, because the real one cannot be switched off here. */
const recordEngine = (projectId: string, field: 'endpoint' | 'id', value: string): void => {
  const db = writableStore()
  try {
    db.query('UPDATE allocations SET snapshot = json_set(snapshot, ?, ?) WHERE project_id = ?').run(
      `$.engine.${field}`,
      value,
      projectId,
    )
  } finally {
    db.close()
  }
}
const engine = async (): Promise<void> => {
  const directory = project('engine', 'compose'),
    deleted = project('lost', 'nothing')
  await silo(directory, ['ci', nameOf('engine'), '--timeout=60s'])
  await silo(deleted, ['ci', nameOf('lost'), '--timeout=60s'])
  const before = await objects(nameOf('engine'))
  const [{ projectId }, other] = [await state(directory), await state(deleted)]
  rmSync(deleted, { recursive: true })
  recordEngine(projectId, 'id', 'an-engine-that-was-reset')
  recordEngine(other.projectId, 'endpoint', `unix://${root}/absent.sock`)
  assert.equal((await state(directory)).phase, 'retained')
  await refused(directory, ['down', '--clean'], 'ENGINE_CHANGED')
  await refused(root, ['release', other.projectId], 'ENGINE_UNAVAILABLE')
  await silo(directory, ['down', '--clean', '--without-docker'])
  await silo(root, ['release', other.projectId, '--without-docker'])
  assert.deepEqual(await objects(nameOf('engine')), before)
  // Nothing knows these containers any more, so the rehearsal removes its own by hand.
  for (const kind of ['container', 'network'] as const) {
    const ids = await docker(
      kind,
      'ls',
      ...(kind === 'container' ? ['--all'] : []),
      '--quiet',
      '--filter',
      `label=com.docker.compose.project=${composeOf('engine')}`,
    )
    if (ids)
      await docker(
        kind,
        'rm',
        ...(kind === 'container' ? ['--force', '--volumes'] : []),
        ...ids.split('\n'),
      )
  }
  passed('without its engine a project shows its status, refuses cleanup, and can be dropped')
}

const release14 = async (): Promise<void> => {
  const old = { cli: path.resolve(values.old!) }
  await addNeighbours('handed')
  const beside = project('beside', 'compose'),
    handed = project('handed', 'k3d'),
    next = project('next', 'nothing')
  for (const directory of [beside, handed]) labelForOldSilo(directory)
  await silo(beside, ['ci', nameOf('beside'), '--timeout=60s'], old)
  await silo(next, ['env', nameOf('next')])
  await silo(beside, ['down'], old)
  await silo(beside, ['ci', '--timeout=60s'], old)
  await silo(beside, ['down', '--clean'], old)
  await silo(beside, ['env', nameOf('beside')], old)
  passed('silo 1.4 starts, runs and cleans up beside this version')

  for (const both of [false, true]) {
    const proc = start(handed, nameOf('handed'), old.cli)
    await until(
      '1.4 runs Tilt and Compose',
      async () => runningLaunch(handed, 'tilt-up') !== undefined && (await composeRuns('handed')),
      180_000,
    )
    const launch = runningLaunch(handed, 'tilt-up')!
    if (both) {
      process.kill(launch.supervisorPid!, 'SIGKILL')
      proc.kill('SIGKILL')
    }
    const db = writableStore()
    try {
      db.query("UPDATE projects SET physical_root = '99:' || rowid WHERE root = ?").run(handed)
    } finally {
      db.close()
    }
    const { ports, phase } = await state(handed)
    // Without silo and its supervisor, Tilt may have ended by itself.
    assert(phase === 'running' || (both && phase === 'cleanup-required'), `the phase is ${phase}`)
    assert.equal((await silo(handed, ['down'])).project?.phase, 'retained')
    await proc.exited
    processes.delete(proc)
    assert(groupGone(launch.groupId!) && !(await composeRuns('handed')))
    await silo(handed, ['ci', '--timeout=120s'])
    assert.deepEqual((await state(handed)).ports, ports)
    assert.equal((await attempt(handed, ['down', '--clean'], old)).code, 1)
    await silo(handed, ['down', '--delete-cluster', '--clean'])
    await assertClean('handed')
    await assertForeignUntouched()
    passed(
      `a running project of 1.4${both ? ', killed with its supervisor,' : ''} with a changed disk number is stopped, started again and cleaned`,
    )
  }
  for (const directory of [beside, next]) await silo(directory, ['down', '--clean'])
}

const together = async (): Promise<void> => {
  const clients = [cli, path.resolve(values.old!)]
  const directories = Array.from({ length: 8 }, (_, index) =>
    project(`together${index}`, 'nothing', '[slots.rehearsal]\ncap = 1\nports = 2\n'),
  )
  for (let round = 0; round < 6; round++) {
    const slots = directories
      .slice(0, 2)
      .map((cwd, index) =>
        command(cwd, [
          process.execPath,
          clients[index]!,
          'run',
          '--slot',
          'rehearsal',
          '--wait',
          '60s',
          '--',
          'true',
        ]),
      )
    await Promise.all(
      directories.map((directory, index) =>
        silo(directory, ['env', nameOf(`together${index}`)], { cli: clients[index % 2]! }),
      ),
    )
    for (const { code, stderr } of await Promise.all(slots)) assert.equal(code, 0, stderr)
    const ports = directories.flatMap((directory) =>
      [
        ...readFileSync(path.join(directory, '.localnet.env'), 'utf8').matchAll(
          /^(?:APP|TILT)_PORT=(\d+)$/gm,
        ),
      ].map((match) => match[1]),
    )
    assert.deepEqual([ports.length, new Set(ports).size], [16, 16])
    await Promise.all(
      directories.map((directory, index) =>
        silo(directory, ['down', '--clean'], { cli: clients[index % 2]! }),
      ),
    )
  }
  passed('eight projects of two versions start and clean up at once, six times, beside slots')
}

/** The same folder gives the same setup, whatever the shell holds and whatever text was edited. */
const isolation = async (): Promise<void> => {
  const old = { cli: path.resolve(values.old!) }
  const generated = async (directory: string, client?: Client): Promise<string> => {
    await silo(directory, ['env'], client)
    const { name } = (await state(directory)).allocation!.state
    projects.push({ directory, compose: `localnet-${name}` })
    return name
  }

  const shell = project('shell', 'compose')
  appendFileSync(
    path.join(shell, 'Tiltfile'),
    'local(\'env | grep -E "^(DATABASE_URL|SILO_PROFILE|TILT_PORT|COMPOSE_|K3D_)" > tilt-env\')\n',
  )
  writeFileSync(
    path.join(shell, 'compose.yaml'),
    readFileSync(path.join(shell, 'compose.yaml'), 'utf8').replace(
      'services:\n',
      'services:\n  extra:\n    image: redis:7-alpine\n    profiles: ["extras"]\n',
    ),
  )
  const leftovers = {
    SILO_PROFILE: 'alternative',
    COMPOSE_FILE: '/somebody/compose.yaml',
    COMPOSE_PROFILES: 'extras',
    COMPOSE_PROJECT_NAME: 'somebody',
    K3D_CLUSTER_NAME: 'somebody',
    TILT_PORT: '1',
  }
  const env = { ...baseEnv, ...leftovers, DATABASE_URL: 'postgres://passes' }
  for (const args of [
    ['ci', nameOf('shell'), '--timeout=60s'],
    ['down', '--clean'],
  ]) {
    const { code, stderr, result } = await attempt(shell, args, { env })
    assert.equal(code, 0, stderr)
    assert(
      stderr.includes(
        `Ignored variables from this shell or a .env file: ${Object.keys(leftovers).sort().join(', ')}.`,
      ) && !stderr.includes('somebody'),
      stderr,
    )
    if (args[0] !== 'ci') continue
    assert.equal(result.project?.allocation?.state.profile, undefined)
    assert.deepEqual(
      (await objects(composeOf('shell'))).filter((name) => name.startsWith('container/')),
      [`container/${composeOf('shell')}-web-1`],
    )
    const seen = readFileSync(path.join(shell, 'tilt-env'), 'utf8').split('\n')
    assert(
      seen.includes('DATABASE_URL=postgres://passes') &&
        seen.includes(`COMPOSE_PROJECT_NAME=${composeOf('shell')}`),
    )
    assert(
      !seen.some((line) =>
        /^(SILO_PROFILE|COMPOSE_FILE|COMPOSE_PROFILES|K3D_CLUSTER_NAME)=/.test(line),
      ),
    )
  }
  await assertClean('shell')
  passed("another project's variables in the shell steer nothing and are named")

  const steady = project('one/steady', 'compose'),
    sibling = project('two/steady', 'compose')
  const name = await generated(steady)
  assert.notEqual(await generated(sibling), name)
  await silo(steady, ['ci', '--timeout=60s'])
  await docker('exec', `localnet-${name}-web-1`, 'sh', '-c', 'echo proof > /kept/proof')
  await silo(steady, ['down', '--clean'])
  assert.equal(await generated(steady), name)
  await silo(steady, ['ci', '--timeout=60s'])
  assert.equal(await docker('exec', `localnet-${name}-web-1`, 'cat', '/kept/proof'), 'proof')
  await silo(steady, ['down', '--clean'])
  await addForeign(
    'container',
    `their-steady-${run}`,
    '--label',
    `com.docker.compose.project=localnet-${name}`,
  )
  assert.notEqual(await generated(steady), name)
  for (const directory of [steady, sibling]) await silo(directory, ['down', '--clean'])
  await assertForeignUntouched()
  passed(
    'a generated name and its volume come back, and a name that is taken gives way to the next',
  )

  const edited = project('edited', 'k3d'),
    config = path.join(edited, 'silo.toml')
  await silo(edited, ['ci', nameOf('edited'), '--timeout=120s'])
  const before = await state(edited)
  appendFileSync(config, '# only text\n')
  await silo(edited, ['env'])
  assert.equal((await state(edited)).generation, before.generation)
  writeFileSync(
    config,
    readFileSync(config, 'utf8').replace(
      '[ports]\n',
      `[ports]\nNEW_PORT = ${before.ports.APP_PORT}\n`,
    ),
  )
  const there = await objects(nameOf('edited'))
  await refused(edited, ['ci', '--timeout=120s'], 'ALREADY_RUNNING')
  assert.deepEqual(await objects(nameOf('edited')), there)
  await silo(edited, ['down'])
  await refused(edited, ['env'], 'ALREADY_RUNNING')
  assert(
    (await objects(nameOf('edited'))).includes(`container/k3d-${composeOf('edited')}-server-0`),
  )
  await silo(edited, ['down', '--delete-cluster'])
  await silo(edited, ['ci', '--timeout=120s'])
  const { NEW_PORT, ...others } = (await state(edited)).ports
  assert.deepEqual(others, before.ports)
  assert(NEW_PORT !== undefined && !Object.values(others).includes(NEW_PORT))
  await silo(edited, ['down', '--delete-cluster', '--clean'])
  await assertClean('edited')
  passed(
    'an edit of text changes nothing; a changed setting waits for the containers and the cluster and keeps the other ports',
  )

  for (const before of ['reserved', 'stopped', 'running'] as const) {
    const running = before === 'running',
      upgraded = project(`upgraded-${before}`, 'nothing')
    const given = await generated(upgraded, old),
      { ports } = await state(upgraded)
    if (before === 'stopped')
      for (const args of [['ci', '--timeout=60s'], ['down']]) await silo(upgraded, args, old)
    const proc = running ? start(upgraded, given, old.cli) : undefined
    if (running)
      await until('Tilt of 1.4 answers', async () => (await body(ports.TILT_PORT!)) !== null)
    appendFileSync(path.join(upgraded, 'silo.toml'), '# only text\n')
    await silo(upgraded, ['env'])
    const now = await state(upgraded)
    assert.deepEqual([now.allocation?.state.name, now.ports, now.phase], [given, ports, before])
    await silo(upgraded, ['down'])
    if (proc) {
      await proc.exited
      processes.delete(proc)
    }
    await silo(upgraded, ['ci', '--timeout=60s'])
    assert.deepEqual((await state(upgraded)).ports, ports)
    await silo(upgraded, ['down', '--clean'])
  }
  passed(
    'a project of 1.4, stopped or running, keeps its generated name and ports, also after an edit',
  )
}

/** Silo 0.x keeps its records in JSON files. Every command refuses while one is there. */
const legacy = async (): Promise<void> => {
  const [legacy09, legacy05] = [path.resolve(values.legacy09!), path.resolve(values.legacy05!)]
  const old = project('old', 'nothing'),
    peer = project('peer', 'nothing')
  const home = path.join(root, 'home'),
    override = path.join(root, 'registry')
  mkdirSync(home)
  const oldClient = async (cwd: string, client: string, env: Client['env'], ...args: string[]) => {
    const { code, stdout, stderr } = await command(cwd, [process.execPath, client, ...args], env)
    assert.equal(code, 0, stdout + stderr)
  }
  for (const registry of [
    path.join(account, '.silo/instances'),
    path.join(home, '.silo/instances'),
    override,
  ]) {
    assert(
      !existsSync(registry) || readdirSync(registry).length === 0,
      `There is legacy state in ${registry}`,
    )
    const env = { ...baseEnv, HOME: home, SILO_PORT_REGISTRY_DIR: registry }
    await oldClient(old, legacy09, env, 'env', nameOf('old'))
    const watched = [old, peer, home, registry, store]
    const before = watched.map(snapshot)
    for (const directory of [old, peer])
      for (const name of ['env', 'up', 'ci', 'down', 'status']) {
        const result = await refused(directory, [name], 'LEGACY_STATE', {
          env: {
            ...baseEnv,
            HOME: home,
            ...(registry === override ? { SILO_PORT_REGISTRY_DIR: override } : {}),
          },
        })
        assert(
          result.changed === false &&
            result.found?.some((entry) => path.dirname(entry.path) === registry),
        )
      }
    assert.deepEqual(watched.map(snapshot), before)
    await oldClient(old, legacy09, env, 'down', '--clean')
  }
  writeFileSync(path.join(old, '.silo.lock'), '{malformed')
  await refused(old, ['env'], 'LEGACY_STATE')
  rmSync(path.join(old, '.silo.lock'))
  await silo(peer, ['env', nameOf('peer')])
  const { claims } = await state(peer)
  for (const [label, client] of [
    ['late09', legacy09],
    ['late05', legacy05],
  ] as const) {
    const late = project(label, 'nothing')
    if (client === legacy05)
      writeFileSync(
        path.join(late, 'silo.toml'),
        'version = 1\n[ports]\nAPP_PORT = 28127\nTILT_PORT = 28128\n',
      )
    const env = { ...baseEnv, HOME: home, SILO_PORT_REGISTRY_DIR: override },
      before = digest(store)
    await oldClient(late, client, env, 'env', nameOf(label))
    await oldClient(late, client, env, 'down', '--clean')
    assert.equal(digest(store), before)
  }
  assert.deepEqual((await state(peer)).claims, claims)
  await silo(peer, ['down', '--clean'])
  passed('a record of silo 0.x stops all five commands, which change nothing')
}

const check = async (): Promise<void> => {
  type Kill = 'silo' | 'both'
  const label = 'check'
  const directory = project(label, 'k3d')
  const name = nameOf(label)
  await addNeighbours(label)
  const launchCheck = (cwd: string, script: string, ...options: string[]) => {
    const errors = path.join(root, `check-${++commandNumber}.log`)
    const proc = Bun.spawn([process.execPath, cli, 'check', ...options, '--', 'sh', '-c', script], {
      cwd,
      env: baseEnv,
      detached: true,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: Bun.file(errors),
    })
    processes.add(proc)
    const ended = Promise.all([proc.exited, new Response(proc.stdout).text()]).then(
      ([code, stdout]) => ({ code, stdout, stderr: () => readFileSync(errors, 'utf8') }),
    )
    return { proc, ended }
  }
  const runCheck = async (cwd: string, script: string, ...options: string[]) => {
    const { code, stdout } = await launchCheck(cwd, script, ...options).ended
    return { code, stdout }
  }
  const assertRefused = async (cwd: string, reason: string) => {
    const { code, stdout, stderr } = await launchCheck(cwd, 'echo ran').ended
    assert.deepEqual({ code, stdout }, { code: 1, stdout: '' })
    assert(stderr().includes(reason), stderr())
  }
  /** The stack answers while the command runs, and the command says so on stdout. */
  const probe =
    'docker ps -q --filter label=com.docker.compose.project=$COMPOSE_PROJECT_NAME | grep -q . && kubectl get nodes >/dev/null && echo "up $APP_PORT"'
  const assertStackGone = async (of: string) => {
    const left = (await objects(composeOf(of))).filter(
      (object) => !object.includes(`${nameOf(of)}2`) && !object.includes('k3d-'),
    )
    assert.deepEqual(
      left.filter((object) => object !== `volume/${composeOf(of)}_kept`),
      [],
    )
  }

  const passing = await runCheck(directory, probe, name)
  const { ports } = await state(directory)
  assert.deepEqual(passing, { code: 0, stdout: `up ${ports.APP_PORT}\n` })
  await assertStackGone(label)
  assert.equal((await runCheck(directory, `${probe}; exit 7`)).code, 7)
  await assertStackGone(label)
  await assertForeignUntouched()
  passed('check gives the command the stack and its exit code, and keeps only the cluster')

  const work = 'exec sleep 300'
  const at = (kind: string) => () => runningLaunch(directory, kind) !== undefined
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    for (const kind of ['tilt-ci', 'check']) {
      const { proc, ended } = launchCheck(directory, work)
      await until(`check reaches ${kind}`, at(kind))
      const { groupId } = runningLaunch(directory, kind)!
      proc.kill(signal)
      assert.equal((await ended).code, signal === 'SIGINT' ? 130 : 143)
      assert(groupGone(groupId!), `${kind} still runs`)
      await assertStackGone(label)
    }
  await assertForeignUntouched()
  passed('an interrupt of a check during its start or its command removes the stack')

  /** The cleanup since the last start, read from the store without silo. A start has none until it ends. */
  const lastCleanup = () => {
    const db = new Database(store, { readonly: true })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
      const row = db
        .query<{ snapshot: string }, [string]>(
          'SELECT snapshot FROM allocations JOIN projects ON projects.id = allocations.project_id AND projects.generation = allocations.generation WHERE projects.root = ?',
        )
        .get(directory)
      return z
        .object({
          lifecycle: z.object({
            cleanup: z.object({ ended: z.boolean(), k3d: z.boolean() }).nullable(),
          }),
        })
        .parse(JSON.parse(row!.snapshot)).lifecycle.cleanup
    } finally {
      db.close()
    }
  }
  const commandRan = path.join(directory, 'command-ran')
  const again = launchCheck(directory, `touch ${commandRan}; exit 3`)
  await until(
    'the last cleanup begins',
    () => existsSync(commandRan) && lastCleanup()?.ended === false,
    120_000,
    5,
  )
  again.proc.kill('SIGINT')
  const finished = await again.ended
  assert.equal(finished.code, 3)
  assert.match(finished.stderr(), /Removing the stack\. Interrupt again/)
  await assertStackGone(label)
  passed('an interrupt during the last cleanup lets it finish')

  // The first three need a project without a cluster, the others one with it.
  for (const [kind, killed] of [
    ['k3d-network-create', 'both'],
    ['k3d-cluster-create', 'silo'],
    ['k3d-cluster-create', 'both'],
    ['tilt-ci', 'silo'],
    ['tilt-ci', 'both'],
    ['check', 'silo'],
    ['check', 'both'],
  ] as [string, Kill][]) {
    if (kind.startsWith('k3d-')) await silo(directory, ['down', '--delete-cluster'])
    const { proc } = launchCheck(directory, work)
    await until(`check reaches ${kind}`, at(kind), 180_000, 5)
    const launch = runningLaunch(directory, kind)!
    if (killed === 'both') process.kill(launch.supervisorPid!, 'SIGKILL')
    proc.kill('SIGKILL')
    await proc.exited
    assert.deepEqual(await runCheck(directory, probe), { code: 0, stdout: passing.stdout }, kind)
    assert(groupGone(launch.groupId!), `${kind} still runs`)
    await assertStackGone(label)
    await assertForeignUntouched()
  }
  passed('after kill -9 in each step of a check, the next check cleans up and passes')

  const clusterId = () =>
    docker('container', 'inspect', '--format', '{{.Id}}', `k3d-${composeOf(label)}-server-0`)
  const unfinished = await clusterId()
  const deleting = launchCheck(directory, 'true', '--delete-cluster')
  await until(
    'the cluster is being deleted',
    () => lastCleanup()?.k3d === true && lastCleanup()?.ended === false,
    180_000,
    5,
  )
  deleting.proc.kill('SIGKILL')
  await deleting.proc.exited
  assert.deepEqual(lastCleanup(), { ended: false, k3d: true })
  assert.equal((await runCheck(directory, probe)).code, 0)
  assert.notEqual(await clusterId(), unfinished, 'the half deleted cluster is used again')
  assert.equal((await runCheck(directory, 'true', '--delete-cluster')).code, 0)
  await assertClean(label)
  await assertForeignUntouched()
  passed('a cluster whose deletion was killed does not stop the next check')

  const oldCli = path.resolve(values.old!)
  for (const [of, client] of [
    ['besidenew', cli],
    ['besideold', oldCli],
  ] as const) {
    const beside = project(of, 'compose')
    if (client === oldCli) labelForOldSilo(beside)
    const up = start(beside, nameOf(of), client)
    await until(`${of} runs`, () => composeRuns(of), 120_000)
    await until(`${of} released its operation`, async () => {
      const { result } = await attempt(beside, ['status'], { cli: client })
      return !(result.project as { operation?: unknown } | undefined)?.operation
    })
    const before = await objects(composeOf(of))
    await assertRefused(beside, 'ALREADY_RUNNING')
    assert.deepEqual(await objects(composeOf(of)), before)
    // The version that started it still owns it.
    await silo(beside, ['down', '--clean'], { cli: client })
    await up.exited
    await assertClean(of)
  }
  passed('check beside a running up, of this version or 1.4, refuses and changes nothing')

  const mine = project('mine', 'compose')
  const theirs = project('theirs', 'compose')
  labelForOldSilo(theirs)
  const held = launchCheck(mine, work, nameOf('mine'))
  const old = { cli: oldCli }
  await silo(theirs, ['ci', nameOf('theirs')], old)
  await until('the check works', () => runningLaunch(mine, 'check') !== undefined, 120_000)
  await assertRefused(mine, 'BUSY')
  assert(await composeRuns('mine'))
  await silo(theirs, ['down', '--clean'], old)
  assert(await composeRuns('mine'))
  assert(!(await composeRuns('theirs')))
  held.proc.kill('SIGINT')
  assert.equal((await held.ended).code, 130)
  await assertStackGone('mine')
  passed('two folders at once, one on 1.4, do not touch each other, and a second start is refused')
}

const suites: Record<
  string,
  { run: () => Promise<void>; needs: ('old' | 'legacy09' | 'legacy05')[] }
> = {
  // First, because one record of silo 0.x stops every other project in the account.
  legacy: { run: legacy, needs: ['legacy09', 'legacy05'] },
  live: { run: live, needs: [] },
  files: { run: files, needs: [] },
  cluster: { run: cluster, needs: [] },
  taken: { run: taken, needs: [] },
  crash: { run: crash, needs: [] },
  interrupted: { run: interrupted, needs: [] },
  gone: { run: gone, needs: [] },
  engine: { run: engine, needs: [] },
  release14: { run: release14, needs: ['old'] },
  together: { run: together, needs: ['old'] },
  isolation: { run: isolation, needs: ['old'] },
  check: { run: check, needs: ['old'] },
}
const chosen = values.suite === 'all' ? Object.keys(suites) : values.suite.split(',')
for (const name of chosen)
  assert(suites[name], `Unknown suite ${name}; use ${Object.keys(suites).join(', ')}`)
for (const name of chosen)
  for (const option of suites[name]!.needs)
    assert(values[option], `Suite ${name} needs --${option}`)

log({
  platform: process.platform,
  arch: process.arch,
  bun: Bun.version,
  account,
  silo: cli,
  sha256: digest(cli),
  suites: chosen,
})
const failures: string[] = []
try {
  for (const name of chosen) await suites[name]!.run()
} catch (error) {
  failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error))
}
for (const proc of processes) {
  proc.kill('SIGTERM')
  await proc.exited
}
// After a failure this leaves nothing behind; after a success there is nothing to do.
for (const { directory } of projects) {
  if (!existsSync(directory)) continue
  const { code, result } = await attempt(directory, ['down', '--delete-cluster', '--clean'])
  if (code !== 0) failures.push(`cleanup of ${directory}: ${result.message}`)
}
for (const { kind, id } of foreign) await docker(kind, 'rm', id)
for (const { compose } of projects)
  for (const volume of await objects(`volume/${compose}_kept`))
    await docker('volume', 'rm', volume.slice('volume/'.length))
for (const failure of failures) log({ failure })
log({ result: failures.length === 0 ? 'pass' : 'fail', suites: chosen, evidence: root })
if (failures.length > 0) process.exitCode = 1
