import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import { storeAsRelease14 } from '../core/fixtures/release_1_4'
import { addObject } from './fixtures/docker'
import { installStandIns } from './fixtures/stand_ins'
import { createWorld } from './fixtures/world'

let base: string
beforeAll(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'silo-isolation-'))
  installStandIns(path.join(base, 'bin'))
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true })
})
const world = (label: string) => createWorld(base, label)

const configure = (root: string, text: string): void =>
  writeFileSync(path.join(root, 'silo.toml'), `version = 1\n${text}`)
const PORTS = '[ports]\nTILT_PORT = "random"\nAPP_PORT = "random"\n'

const readEnv = (file: string): Record<string, string> =>
  Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) => /^[A-Z]\w*=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  )

const LEFTOVERS = {
  SILO_PROFILE: 'secret-profile',
  COMPOSE_FILE: '/secret/compose.yaml',
  COMPOSE_PROFILES: 'secret-extras',
  COMPOSE_PROJECT_NAME: 'secret-project',
  K3D_CLUSTER_NAME: 'secret-cluster',
  TILT_PORT: '10350',
}
const warningOf = (stderr: string) =>
  stderr
    .split('\n')
    .filter((line) => line.includes('Ignored variables from this shell or a .env file'))

test("another project's variables in the shell steer nothing and are named without their values", async () => {
  const { project, silo, env, home } = await world('shell')
  const root = project('dev')
  configure(
    root,
    `${PORTS}[hooks]\npre-up = ["env > hook-env"]\n[profiles.secret-profile]\nports.EXTRA_PORT = "random"\n`,
  )
  writeFileSync(path.join(root, 'record-env'), '')
  Object.assign(env, LEFTOVERS, {
    DATABASE_URL: 'postgres://passes-through',
    KUBECONFIG: path.join(home, 'outside-cluster'),
  })

  for (const command of [['env', 'dev'], ['ci'], ['down'], ['down', '--clean']]) {
    const { exitCode, result, stderr } = await silo(root, ...command)
    expect(exitCode, stderr).toBe(0)
    expect(warningOf(stderr)).toEqual([
      expect.stringContaining(
        'COMPOSE_FILE, COMPOSE_PROFILES, COMPOSE_PROJECT_NAME, K3D_CLUSTER_NAME, SILO_PROFILE, TILT_PORT.',
      ),
    ])
    expect(warningOf(stderr)[0]).toContain('--profile')
    expect(stderr).not.toContain('secret')
    if (command[0] !== 'ci') continue
    const { ports, profile } = result.project.allocation.state
    expect(profile).toBeUndefined()
    for (const file of ['hook-env', 'tilt-env']) {
      const seen = readEnv(path.join(root, file))
      expect(
        Object.keys(seen).filter((name) => /^(COMPOSE_|K3D_|SILO_PROFILE$)/.test(name)),
      ).toEqual(['COMPOSE_PROJECT_NAME'])
      expect(seen).toMatchObject({
        COMPOSE_PROJECT_NAME: 'localnet-dev',
        TILT_PORT: String(ports.TILT_PORT),
        DATABASE_URL: env.DATABASE_URL!,
        KUBECONFIG: env.KUBECONFIG!,
      })
    }
  }
}, 60_000)

test("up starts Tilt without another project's variables", async () => {
  const { project, ok, env, busy } = await world('up')
  const root = project('dev')
  rmSync(path.join(root, 'quick-ci'))
  writeFileSync(path.join(root, 'record-env'), '')
  Object.assign(env, LEFTOVERS)
  const proc = await busy(root, 'up', 'dev')
  expect(
    Object.keys(readEnv(path.join(root, 'tilt-env'))).filter((name) =>
      /^(COMPOSE_|K3D_|SILO_PROFILE$)/.test(name),
    ),
  ).toEqual(['COMPOSE_PROJECT_NAME'])
  await ok(root, 'down', '--clean')
  await proc.exited
}, 60_000)

test('a .env file in the project does not bring the variables back', async () => {
  const { project, silo } = await world('dotenv')
  const root = project('dev')
  configure(root, '[ports]\nAPP_PORT = "random"\n[hooks]\npre-up = ["env > hook-env"]\n')
  writeFileSync(path.join(root, 'record-env'), '')
  writeFileSync(
    path.join(root, '.env'),
    'SILO_PROFILE=stale\nTILT_PORT=3300\nCOMPOSE_PROFILES=stale\nDATABASE_URL=kept\n',
  )
  const { exitCode, stderr } = await silo(root, 'ci', 'dev')
  expect(exitCode, stderr).toBe(0)
  for (const file of ['hook-env', 'tilt-env']) {
    const { SILO_PROFILE, TILT_PORT, COMPOSE_PROFILES, DATABASE_URL } = readEnv(
      path.join(root, file),
    )
    expect([SILO_PROFILE, TILT_PORT, COMPOSE_PROFILES, DATABASE_URL]).toEqual([
      undefined,
      undefined,
      undefined,
      'kept',
    ])
  }
}, 60_000)

test('a crash in the store is repaired whatever the shell holds', async () => {
  const { home, project, ok, env, storePath } = await world('journal')
  const root = project('dev')
  await ok(root, 'env', 'dev')
  // Copies the store and its journal in the middle of a write, which is what a kill leaves.
  const db = new Database(storePath)
  const crashed = path.join(home, 'crashed')
  db.exec(
    'PRAGMA cache_size = 1; PRAGMA cache_spill = 1; BEGIN IMMEDIATE; CREATE TABLE filler (x); INSERT INTO filler SELECT randomblob(4000) FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT i FROM n); UPDATE projects SET root = root;',
  )
  for (const suffix of ['', '-journal']) cpSync(storePath + suffix, crashed + suffix)
  db.exec('ROLLBACK')
  db.close()
  for (const suffix of ['', '-journal']) cpSync(crashed + suffix, storePath + suffix)
  expect(readFileSync(`${storePath}-journal`)[0], 'SQLite sees a journal to roll back').not.toBe(0)
  env.TILT_PORT = LEFTOVERS.TILT_PORT
  expect((await ok(root, 'down', '--clean')).project).toBeNull()
}, 60_000)

test('a TILT_PORT that silo.toml does not name never reaches Tilt', async () => {
  const { project, ok, env } = await world('tilt-port')
  const root = project('dev')
  configure(root, '[ports]\nAPP_PORT = "random"\n')
  writeFileSync(path.join(root, 'record-env'), '')
  env.TILT_PORT = LEFTOVERS.TILT_PORT
  await ok(root, 'ci', 'dev')
  expect(readEnv(path.join(root, 'tilt-env')).TILT_PORT).toBeUndefined()
}, 60_000)

test("a shell that loaded the project's own env file gets no warning", async () => {
  const { project, silo, env } = await world('own-env')
  const root = project('dev')
  configure(root, `${PORTS}[profiles.extra]\nports.EXTRA_PORT = "random"\n`)
  expect((await silo(root, 'env', 'dev', '--profile', 'extra')).exitCode).toBe(0)
  Object.assign(env, readEnv(path.join(root, '.localnet.env')))
  for (const command of [['env'], ['ci'], ['down'], ['down', '--clean']]) {
    const { exitCode, stderr } = await silo(root, ...command)
    expect(exitCode, stderr).toBe(0)
    expect(warningOf(stderr)).toEqual([])
  }
}, 60_000)

test("run passes its caller's Compose variables on", async () => {
  const { project, command, env } = await world('run')
  const root = project('dev')
  env.COMPOSE_PROJECT_NAME = 'callers-choice'
  expect(
    await Bun.spawn([...command, 'run', '--', '/bin/sh', '-c', 'env > run-env'], {
      cwd: root,
      env,
      stdout: 'ignore',
    }).exited,
  ).toBe(0)
  expect(readEnv(path.join(root, 'run-env')).COMPOSE_PROJECT_NAME).toBe('callers-choice')
}, 60_000)

test('a folder without a given name gets the same name again, and a taken one the next', async () => {
  const { home, engine, project, ok } = await world('names')
  mkdirSync(path.join(home, 'other'))
  const [root, sibling] = [project('app'), project('other/app')]
  const nameOf = async (folder: string): Promise<string> =>
    (await ok(folder, 'env')).project.allocation.state.name
  const name = await nameOf(root)
  expect(await nameOf(sibling)).not.toBe(name)
  await ok(root, 'down', '--clean')
  expect(await nameOf(root)).toBe(name)

  await ok(root, 'down', '--clean')
  addObject(engine, 'container', 'foreign', {
    labels: { 'com.docker.compose.project': `localnet-${name}` },
  })
  const next = await nameOf(root)
  expect(next).toMatch(/^app-[a-z0-9]{4}$/)
  expect(next).not.toBe(name)
  await ok(root, 'down', '--clean')
  expect(await nameOf(root)).toBe(next)
}, 60_000)

test('a generated name gives way to a project that reserved it, also with k3d', async () => {
  const { project, ok, silo } = await world('reserved-name')
  const [root, other] = [project('app', { k3d: true }), project('other', { k3d: true })]
  const { name } = (await ok(root, 'env')).project.allocation.state
  await ok(root, 'down', '--clean')
  await ok(other, 'env', name)
  expect((await ok(root, 'env')).project.allocation.state.name).toMatch(/^app-[a-z0-9]{4}$/)
  expect((await silo(root, 'env', name)).result.code).toBe('NAME_CONFLICT')
}, 60_000)

test('text changes nothing, and a changed meaning applies once nothing exists', async () => {
  const { project, ok, silo } = await world('edits')
  const root = project('dev')
  configure(root, `${PORTS}[slots.sim]\ncap = 1\n`)
  const {
    allocation: { state: first },
  } = (await ok(root, 'env', 'dev')).project

  configure(
    root,
    `# a comment\n[ports]\nAPP_PORT = "random"\nTILT_PORT = "random"\n[k3d]\nenabled = false\n[profiles.later]\nports.X_PORT = 4000\n[slots.sim]\ncap = 2\n`,
  )
  expect((await ok(root, 'env')).project).toMatchObject({
    generation: 1,
    allocation: { state: first },
  })
  await ok(root, 'ci')
  expect((await ok(root, 'env')).project.generation).toBe(1)

  const wanted = `[ports]\nNEW_PORT = ${first.ports.APP_PORT}\n${PORTS.replace('[ports]\n', '')}`
  configure(root, wanted)
  const refused = await silo(root, 'ci')
  expect(refused.exitCode).toBe(1)
  expect(refused.result.code).toBe('ALREADY_RUNNING')
  expect((await ok(root, 'status')).project).toMatchObject({ generation: 1, phase: 'retained' })

  await ok(root, 'down')
  const applied = await silo(root, 'env')
  expect(applied.exitCode, applied.stderr).toBe(0)
  expect(applied.stderr).toContain('Applied the changed name, profile or silo.toml.')
  const { ports } = applied.result.project.allocation.state
  expect(ports).toMatchObject(first.ports)
  expect(ports.NEW_PORT).not.toBe(first.ports.APP_PORT)

  const renamed = (await ok(root, 'env', 'renamed')).project.allocation.state
  expect(renamed).toMatchObject({ name: 'renamed', ports })
}, 90_000)

test('a profile applies without --force, is remembered, and --force drops it', async () => {
  const { project, ok, silo } = await world('profiles')
  const root = project('dev')
  const base = `${PORTS}[profiles.one]\nports.ONE_PORT = "random"\n`
  configure(root, base)
  const { ports } = (await ok(root, 'env', 'dev')).project.allocation.state
  expect((await ok(root, 'env', '--profile', 'one')).project.allocation.state).toMatchObject({
    profile: 'one',
    ports,
  })
  expect((await ok(root, 'env')).project.allocation.state.profile).toBe('one')
  configure(root, PORTS)
  const gone = await silo(root, 'env')
  expect(gone.result.code).toBe('PROFILE_MISSING')
  expect(gone.result.message).toContain('--force')
  expect((await ok(root, 'env', '--force')).project.allocation.state.profile).toBeUndefined()
}, 60_000)

test('settings of a k3d that is off matter neither to a new project nor to an existing one', async () => {
  const { project, ok } = await world('k3d-off')
  const root = project('dev')
  await ok(root, 'env', 'dev')
  configure(
    root,
    '[ports]\nTILT_PORT = "random"\n[k3d]\nenabled = false\nargs = ["--port=${INGRESS_PORT}:80@loadbalancer"]\n[profiles.cluster]\nports.INGRESS_PORT = "random"\nk3d.enabled = true\n',
  )
  expect((await ok(root, 'env')).project.generation).toBe(1)
  await ok(root, 'env', '--force')
  await ok(root, 'env', '--profile', 'cluster')
}, 60_000)

test('a changed path of a generated file needs a clean first', async () => {
  const { project, ok, silo } = await world('paths')
  const root = project('dev')
  await ok(root, 'env', 'dev')
  configure(root, `output = "other.env"\n[ports]\nTILT_PORT = "random"\n`)
  expect((await silo(root, 'env')).result.code).toBe('PATH_CONFLICT')
  await ok(root, 'down', '--clean')
  await ok(root, 'env', 'dev')
  expect(readEnv(path.join(root, 'other.env')).COMPOSE_PROJECT_NAME).toBe('localnet-dev')
}, 60_000)

test('a changed config is refused while a k3d cluster exists', async () => {
  const { project, ok, silo, names } = await world('cluster')
  const root = project('dev', { k3d: true })
  await ok(root, 'ci', 'dev')
  await ok(root, 'down')
  const before = names()
  expect(before.some((name) => name.includes('k3d-localnet-dev'))).toBe(true)
  configure(root, `[k3d]\nenabled = true\n${PORTS}`)
  expect((await silo(root, 'env')).result.code).toBe('ALREADY_RUNNING')
  expect(names()).toEqual(before)
}, 60_000)

test('a project that silo 1.4 stopped keeps its generated name and ports, also after an edit', async () => {
  const { project, ok, storePath } = await world('upgrade')
  const root = project('app')
  // silo 1.4 generated a random name, which this version derives from nothing.
  const {
    allocation: { state },
  } = (await ok(root, 'env', 'app-r4nd')).project
  storeAsRelease14(storePath)
  configure(root, '# edited\n[ports]\nTILT_PORT = "random"\n')
  expect((await ok(root, 'env')).project).toMatchObject({
    generation: 1,
    allocation: { state: { name: 'app-r4nd', ports: state.ports } },
  })
  configure(root, PORTS)
  expect((await ok(root, 'env')).project.allocation.state).toMatchObject({
    name: 'app-r4nd',
    ports: state.ports,
  })
}, 60_000)

test('projects that ask for one port at the same moment keep their own and never share', async () => {
  const { project, ok } = await world('race')
  const roots = ['one', 'two', 'three', 'four'].map((name) => project(name))
  const before = await Promise.all(
    roots.map(async (root) => (await ok(root, 'env')).project.allocation.state.ports),
  )
  const wanted = Math.min(...before.map(({ TILT_PORT }) => TILT_PORT)) - 1
  for (const root of roots)
    configure(root, `[ports]\nSHARED_PORT = ${wanted}\nTILT_PORT = "random"\n`)
  const after = await Promise.all(
    roots.map(async (root) => (await ok(root, 'env')).project.allocation.state.ports),
  )
  expect(after.map(({ TILT_PORT }) => TILT_PORT)).toEqual(before.map(({ TILT_PORT }) => TILT_PORT))
  expect(new Set(after.flatMap((ports) => Object.values(ports))).size).toBe(8)
}, 90_000)

test('a missing silo.toml is still what the error names', async () => {
  const { home, silo, env } = await world('missing')
  env.COMPOSE_FILE = 'x'
  expect((await silo(home, 'env')).result.code).toBe('CONFIG_NOT_FOUND')
  expect((await silo(home, 'env', '--config', 'nowhere/silo.toml')).result.code).toBe(
    'CONFIG_NOT_FOUND',
  )
}, 60_000)
