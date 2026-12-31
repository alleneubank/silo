import { afterAll, beforeAll, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectOperation, processAbsent } from '../core/lease_store'
import { addObject } from './fixtures/docker'
import { installStandIns } from './fixtures/stand_ins'
import { createWorld } from './fixtures/world'

let base: string
beforeAll(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'silo-check-'))
  installStandIns(path.join(base, 'bin'))
})
afterAll(() => {
  if (base) rmSync(base, { recursive: true })
})

const FOREIGN = ['container/peer-web-1', 'network/peer_default']

const world = async (label: string) => {
  const created = await createWorld(base, label)
  const { command, env, engine, storePath } = created
  const compose = { labels: { 'com.docker.compose.project': 'peer' } }
  addObject(engine, 'container', 'peer-web-1', compose)
  addObject(engine, 'network', 'peer_default', compose)
  /** Starts `silo check`, whose script runs in the project's folder. */
  const start = (root: string, script: string, ...options: string[]) => {
    const proc = Bun.spawn([...command, 'check', ...options, '--', 'sh', '-c', script], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 40_000,
    })
    const ended = Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }))
    return { proc, ended }
  }
  const check = (root: string, script: string, ...options: string[]) =>
    start(root, script, ...options).ended
  const phase = (root: string) => ProjectOperation.inspect(root, storePath)?.phase
  return { ...created, start, check, phase }
}

const until = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    assert(Date.now() < deadline, 'The condition was not met in time')
    await Bun.sleep(20)
  }
}

/** Says that it runs, and goes on until somebody stops it. */
const WORK = 'echo $$ > working; exec sleep 60'
const isWorking = (root: string) => existsSync(path.join(root, 'working'))

test('the command has the stack, the variables and stdout, its exit code counts, and nothing is left', async () => {
  const { project, check, names, phase } = await world('ends')
  const root = project('dev')
  // More than silo keeps of a command's output.
  writeFileSync(path.join(root, 'loud-ci'), '')
  const passed = await check(root, 'test -e ready && echo "port $TILT_PORT"', 'dev')
  expect(passed.exitCode, passed.stderr).toBe(0)
  expect(passed.stderr).toContain('tilt-log\ntilt-log')
  const port = passed.stdout.match(/^port (\d+)\n$/)?.[1]
  expect(readFileSync(path.join(root, '.localnet.env'), 'utf8')).toContain(`TILT_PORT=${port}`)
  expect(names()).toEqual(FOREIGN)
  expect(phase(root)).toBe('stopped')

  const failed = await check(root, 'echo "port $TILT_PORT"; exit 7')
  expect(failed).toMatchObject({ exitCode: 7, stdout: `port ${port}\n` })
  expect(names()).toEqual(FOREIGN)
}, 60_000)

test('a stack that does not start is removed, and the command does not run', async () => {
  const { project, check, names, phase } = await world('no-start')
  const root = project('dev')
  unlinkSync(path.join(root, 'quick-ci'))
  writeFileSync(path.join(root, 'failing-ci'), '')
  const { exitCode, stdout, stderr } = await check(root, 'echo ran', 'dev')
  expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: '' })
  expect(stderr).toContain('tilt-ci exited 1')
  expect(names()).toEqual(FOREIGN)
  expect(phase(root)).toBe('stopped')
}, 60_000)

test('the same check twice, or beside up, is refused and changes nothing', async () => {
  const { project, start, check, busy, names, ok } = await world('twice')
  const root = project('dev')
  const first = start(root, WORK, 'dev')
  await until(() => isWorking(root))
  const during = names()
  expect(during).toContain('container/localnet-dev-web-1')
  const second = await check(root, 'echo ran')
  expect(second).toMatchObject({ exitCode: 1, stdout: '' })
  expect(second.stderr).toContain(`BUSY: another silo command (process ${first.proc.pid})`)
  expect(names()).toEqual(during)
  first.proc.kill('SIGINT')
  expect((await first.ended).exitCode).toBe(130)

  const other = project('up')
  unlinkSync(path.join(other, 'quick-ci'))
  const up = await busy(other, 'up', 'up')
  await until(() => names().includes('container/localnet-up-web-1'))
  const beside = names()
  const refused = await check(other, 'echo ran')
  expect(refused).toMatchObject({ exitCode: 1, stdout: '' })
  expect(refused.stderr).toContain('ALREADY_RUNNING: silo up runs in this folder')
  expect(names()).toEqual(beside)
  expect((await ok(other, 'status')).project.phase).toBe('running')
  await ok(other, 'down')
  await up.exited
}, 60_000)

test('a stack that ci left is removed before the check starts, also after a changed silo.toml', async () => {
  const { project, ok, check, names } = await world('retained')
  const root = project('dev')
  await ok(root, 'ci', 'dev')
  expect(names()).toContain('container/localnet-dev-web-1')
  writeFileSync(
    path.join(root, 'silo.toml'),
    'version = 1\n[ports]\nTILT_PORT = "random"\nAPP_PORT = "random"\n',
  )
  const { exitCode, stdout, stderr } = await check(root, 'echo "${APP_PORT:+set}"')
  expect({ exitCode, stdout }, stderr).toEqual({ exitCode: 0, stdout: 'set\n' })
  expect(names()).toEqual(FOREIGN)
}, 60_000)

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const) {
  for (const stage of ['start', 'command'] as const)
    test(`${signal} during the ${stage} stops it and removes the stack`, async () => {
      const { project, start, names, phase } = await world(`${signal}-${stage}`)
      const root = project('dev')
      if (stage === 'start') unlinkSync(path.join(root, 'quick-ci'))
      const { proc, ended } = start(root, WORK, 'dev')
      await until(() =>
        stage === 'start' ? names().includes('container/localnet-dev-web-1') : isWorking(root),
      )
      proc.kill(signal)
      const { exitCode, stderr } = await ended
      expect(exitCode, stderr).toBe(code)
      expect(stderr).toContain(`check interrupted by ${signal}.`)
      if (stage === 'command')
        expect(processAbsent(Number(readFileSync(path.join(root, 'working'), 'utf8')))).toBe(true)
      expect(names()).toEqual(FOREIGN)
      expect(phase(root)).toBe('stopped')
    }, 60_000)
}

for (const [end, script, code] of [
  ['the command', 'exit 3', 3],
  ['a failed start', '', 1],
] as const)
  test(`one interrupt during the cleanup after ${end} lets it finish and changes no exit code`, async () => {
    const { project, start, names, phase } = await world(`once-${code}`)
    const root = project('dev')
    if (code === 1) {
      unlinkSync(path.join(root, 'quick-ci'))
      writeFileSync(path.join(root, 'failing-ci'), '')
    }
    writeFileSync(path.join(root, 'hold-docker'), 'container rm')
    const { proc, ended } = start(root, script, 'dev')
    await until(() => existsSync(path.join(root, 'held')))
    proc.kill('SIGINT')
    await Bun.sleep(300)
    expect(names()).toContain('container/localnet-dev-web-1')
    unlinkSync(path.join(root, 'hold-docker'))
    const { exitCode, stderr } = await ended
    expect(exitCode, stderr).toBe(code)
    expect(stderr).toContain('Removing the stack. Interrupt again')
    expect(names()).toEqual(FOREIGN)
    expect(phase(root)).toBe('stopped')
  }, 60_000)

test('a second interrupt during the last cleanup ends silo, and the next check removes the stack', async () => {
  const { project, start, check, names, phase } = await world('second')
  const root = project('dev')
  writeFileSync(path.join(root, 'hold-docker'), 'container rm')
  const { proc, ended } = start(root, 'exit 3', 'dev')
  await until(() => existsSync(path.join(root, 'held')))
  proc.kill('SIGINT')
  // The same interrupt, passed on by a shell.
  proc.kill('SIGINT')
  await Bun.sleep(1500)
  expect(proc.exitCode).toBeNull()
  proc.kill('SIGINT')
  const { exitCode, stderr } = await ended
  expect(exitCode, stderr).toBe(130)
  expect(stderr).toContain('The next silo check here removes it')
  expect(names()).toContain('container/localnet-dev-web-1')
  expect(phase(root)).toBe('cleanup-required')

  unlinkSync(path.join(root, 'hold-docker'))
  const next = await check(root, 'exit 4')
  expect(next.exitCode, next.stderr).toBe(4)
  expect(names()).toEqual(FOREIGN)
}, 60_000)

test("when the stack cannot be removed, silo warns, keeps the command's exit code, and refuses the next check until it can", async () => {
  const { project, check, engine, names } = await world('stuck')
  const root = project('dev')
  const keep = path.join(engine, 'keep.localnet-dev-web-1')
  writeFileSync(keep, '')
  const stuck = await check(root, 'exit 5', 'dev')
  expect(stuck.exitCode, stuck.stderr).toBe(5)
  expect(stuck.stderr).toContain('The stack is not removed: ')
  const refused = await check(root, 'echo ran')
  expect(refused).toMatchObject({ exitCode: 1, stdout: '' })
  expect(refused.stderr).toContain('CLEANUP_REQUIRED: container localnet-dev-web-1')

  unlinkSync(keep)
  expect(await check(root, 'echo ran')).toMatchObject({ exitCode: 0, stdout: 'ran\n' })
  expect(names()).toEqual(FOREIGN)
}, 60_000)

test('a cluster whose deletion was killed is deleted to its end by the next check, which makes a new one', async () => {
  const { project, start, check, names, storePath } = await world('kill-delete')
  const root = project('dev', { k3d: true })
  expect((await check(root, 'true', 'dev')).exitCode).toBe(0)
  const server = 'container/k3d-localnet-dev-server-0'
  expect(names()).toContain(server)
  writeFileSync(path.join(root, 'block-docker'), 'network rm')
  unlinkSync(path.join(root, 'ready'))
  const { proc } = start(root, 'true', '--delete-cluster')
  await until(() => existsSync(path.join(root, 'ready')))
  proc.kill('SIGKILL')
  await proc.exited
  const { state, lifecycle } = ProjectOperation.inspect(root, storePath)!.allocation!
  expect(state.k3dClusterCreated).toBe(true)
  expect(lifecycle.cleanup).toMatchObject({ ended: false, k3d: true })
  expect(names()).not.toContain(server)
  expect(names().length).toBeGreaterThan(FOREIGN.length)

  unlinkSync(path.join(root, 'block-docker'))
  const next = await check(root, 'echo passed')
  expect({ exitCode: next.exitCode, stdout: next.stdout }, next.stderr).toEqual({
    exitCode: 0,
    stdout: 'passed\n',
  })
  expect(names()).toContain(server)
  expect((await check(root, 'true', '--delete-cluster')).exitCode).toBe(0)
  expect(names()).toEqual(FOREIGN)
}, 60_000)

for (const [stage, killed] of [
  ['volume create', 'both'],
  ['k3d', 'silo'],
  ['k3d', 'both'],
  ['command', 'silo'],
  ['command', 'both'],
] as const) {
  test(`kill -9 of ${killed === 'both' ? 'silo and its supervisor' : 'silo'} during ${stage}: the next check cleans up and passes`, async () => {
    const { project, start, check, names, storePath } = await world(
      `kill-${stage.replace(' ', '-')}-${killed}`,
    )
    const root = project('dev', { k3d: true })
    if (stage === 'k3d') writeFileSync(path.join(root, 'block-k3d'), '')
    if (stage === 'volume create') writeFileSync(path.join(root, 'block-docker'), stage)
    const { proc } = start(root, WORK, 'dev')
    await until(() =>
      stage === 'command' ? isWorking(root) : existsSync(path.join(root, 'ready')),
    )
    const launch = ProjectOperation.inspect(root, storePath)!.launches.at(-1)!
    assert(launch.phase === 'running')
    if (killed === 'both') process.kill(launch.supervisorPid, 'SIGKILL')
    proc.kill('SIGKILL')
    await proc.exited
    for (const file of ['block-docker', 'block-k3d', 'working'])
      rmSync(path.join(root, file), { force: true })

    // At once, while the supervisor may still be stopping the command.
    const next = await check(root, 'echo passed')
    expect({ exitCode: next.exitCode, stdout: next.stdout }, next.stderr).toEqual({
      exitCode: 0,
      stdout: 'passed\n',
    })
    expect(processAbsent(-launch.groupId)).toBe(true)
    expect(names()).toContain('container/k3d-localnet-dev-server-0')
    expect(names()).not.toContain('container/localnet-dev-web-1')
    expect((await check(root, 'true', '--delete-cluster')).exitCode).toBe(0)
    expect(names()).toEqual(FOREIGN)
  }, 60_000)
}

test('it needs a command and refuses the options that it does not have', async () => {
  const { project, command, env } = await world('usage')
  const root = project('dev')
  const invoke = (...args: string[]) => {
    const { exitCode, stderr } = Bun.spawnSync([...command, 'check', ...args], { cwd: root, env })
    return { exitCode, stderr: stderr.toString() }
  }
  expect(invoke()).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining('Usage: silo check'),
  })
  expect(invoke('--timeout', '5s', '--', 'true').stderr).toContain('silo check has no --timeout')
  expect(invoke('--clean', '--', 'true').stderr).toContain('silo check has no --clean')
  expect(invoke('-c', 'missing/silo.toml', '--', 'true').stderr).toContain('Config file not found')
  expect(existsSync(path.join(root, '.localnet.env'))).toBe(false)
})
