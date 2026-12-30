import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectOperation, processAbsent } from '../core/lease_store'
import assert from 'node:assert/strict'
import { withTimeout } from '../utils/timeout'
import { Database } from 'bun:sqlite'
import { storeAsRelease14 } from '../core/fixtures/release_1_4'
import { privateAccount } from '../core/fixtures/private_account'
import { installStandIns } from './fixtures/stand_ins'

let base: string
let account: string
let bin: string

beforeAll(async () => {
  base = mkdtempSync(path.join(os.tmpdir(), 'silo-ci-interrupt-'))
  account = path.join(base, 'account')
  bin = path.join(base, 'bin')
  mkdirSync(account)
  mkdirSync(bin)
  installStandIns(bin)
  // Account lookup uses a private store; status import can pause at an explicit
  // fixture marker to expose the final-result signal window. Other behavior is
  // production code, with shell stand-ins at the Docker and Tilt boundaries.
  const statusDelay: Bun.BunPlugin = {
    name: 'status-delay',
    setup(build) {
      build.onLoad({ filter: /\/commands\/status\.ts$/ }, async (args) => ({
        contents: `import * as fixtureFs from "node:fs"; if (fixtureFs.existsSync("delay-final-status")) { fixtureFs.writeFileSync("final-status-ready", "ready"); await Bun.sleep(3000); }\n${await Bun.file(args.path).text()}`,
        loader: 'ts',
      }))
    },
  }
  const build = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, '../cli.ts')],
    target: 'bun',
    outdir: base,
    plugins: [privateAccount(account), statusDelay],
  })
  if (!build.success) throw new AggregateError(build.logs, 'Private CLI build failed')
}, 60_000)

afterAll(() => {
  if (base) rmSync(base, { recursive: true })
})

const waitFor = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000
  while (!condition()) {
    if (Date.now() >= deadline)
      throw new Error('Interrupted command did not reach the expected condition')
    await Bun.sleep(20)
  }
}

test("releases an allocated project's claims and history after its root is deleted", () => {
  const root = path.join(base, 'release')
  const config = path.join(root, 'silo.toml')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: account,
    DOCKER_HOST: 'unix:///private-fixture.sock',
  }
  const invoke = (...args: string[]) =>
    Bun.spawnSync([process.execPath, path.join(base, 'cli.js'), ...args, '--json'], {
      cwd: base,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
  mkdirSync(root)
  const canonicalRoot = realpathSync(root)
  writeFileSync(config, 'version = 1\n[ports]\nTILT_PORT = "random"\n')
  expect(invoke('env', 'release', '--config', config).exitCode).toBe(0)
  writeFileSync(config, 'version = 1\n[ports]\nTILT_PORT = "random"\n# new configuration\n')
  const reservation = invoke('env', 'release', '--force', '--config', config)
  expect(reservation.exitCode, reservation.stderr.toString()).toBe(0)
  const { projectId, generation, allocation } = JSON.parse(reservation.stdout.toString()).project
  expect(generation).toBe(2)
  const port = allocation.state.ports.TILT_PORT
  rmSync(root, { recursive: true })

  const down = invoke('down', '--clean', '--config', config)
  expect(down.exitCode).toBe(1)
  expect(JSON.parse(down.stdout.toString()).message).toContain('ENOENT')

  const db = new Database(path.join(account, '.silo/leases.sqlite'), { readonly: true })
  try {
    const history = () =>
      db
        .query('SELECT generation FROM allocations WHERE project_id = ? ORDER BY generation')
        .all(projectId)
    const claims = () =>
      db
        .query("SELECT resource FROM claims WHERE project_id = ? AND domain = 'host-port'")
        .all(projectId)
    expect(history()).toEqual([{ generation: 1 }, { generation: 2 }])
    expect(claims()).toEqual([{ resource: String(port) }])
    const release = invoke('release', projectId)
    expect(release.exitCode, release.stderr.toString()).toBe(0)
    expect(release.stdout.toString()).toContain('"released"')
    expect(JSON.parse(release.stdout.toString())).toEqual({
      schemaVersion: 1,
      changed: true,
      released: { projectId, root: canonicalRoot, generation },
    })
    expect(history()).toEqual([])
    expect(claims()).toEqual([])
  } finally {
    db.close()
  }

  const listing = JSON.parse(invoke('status', '--list').stdout.toString())
  expect(
    listing.projects.some((project: { projectId: string }) => project.projectId === projectId),
  ).toBe(false)
  mkdirSync(root)
  writeFileSync(config, `version = 1\n[ports]\nTILT_PORT = ${port}\n`)
  const reuse = invoke('env', 'release', '--config', config)
  expect(reuse.exitCode, reuse.stderr.toString()).toBe(0)
  const reused = JSON.parse(reuse.stdout.toString()).project
  expect(reused.projectId).not.toBe(projectId)
  expect(reused.allocation.state.ports.TILT_PORT).toBe(port)
}, 25_000)

test('a signal while down writes its answer changes neither the answer nor the stored project', async () => {
  const root = path.join(base, 'late-signal')
  mkdirSync(root)
  writeFileSync(
    path.join(root, 'silo.toml'),
    'version = 1\n[ports]\nTILT_PORT = "random"\n#' + 'x'.repeat(940_000) + '\n',
  )
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: account,
    SILO_PORT_REGISTRY_DIR: path.join(account, 'registry'),
  }
  const spawn = (...args: string[]) =>
    Bun.spawn([process.execPath, path.join(base, 'cli.js'), ...args, '--json'], {
      cwd: root,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    })
  const created = spawn('env', 'late-signal')
  await new Response(created.stdout).text()
  expect(await created.exited).toBe(0)

  // The answer is larger than a pipe holds, and its reader stops after one byte: silo is still writing when the signal comes.
  const file = (name: string) => path.join(root, name)
  const pipeline = Bun.spawn(
    [
      'sh',
      '-c',
      `{ sh -c 'echo $$ > pid; exec "$@"' - "$@"; echo $? > code; } | { dd bs=1 count=1 of=first 2>/dev/null; while [ ! -e go ]; do sleep 0.05; done; cat > rest; }`,
      '-',
      process.execPath,
      path.join(base, 'cli.js'),
      'down',
      '--json',
    ],
    { cwd: root, env, stdout: 'ignore', stderr: 'ignore', timeout: 20_000 },
  )
  try {
    await waitFor(() => existsSync(file('first')) && readFileSync(file('first')).length === 1)
    process.kill(Number(readFileSync(file('pid'), 'utf8')), 'SIGINT')
    await Bun.sleep(300)
  } finally {
    writeFileSync(file('go'), '')
  }
  await pipeline.exited
  expect(readFileSync(file('code'), 'utf8').trim()).toBe('0')
  expect(
    JSON.parse(readFileSync(file('first'), 'utf8') + readFileSync(file('rest'), 'utf8')).project
      .problem,
  ).toBe(null)

  const status = spawn('status')
  expect(JSON.parse(await new Response(status.stdout).text()).project.problem).toBe(null)
  expect(await status.exited).toBe(0)
}, 60_000)

test('an invalid silo.toml gives every command the same error code', () => {
  const root = path.join(base, 'invalid-config')
  mkdirSync(root)
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: account,
    SILO_PORT_REGISTRY_DIR: path.join(account, 'registry'),
  }
  const answer = (...args: string[]) => {
    const { exitCode, stdout } = Bun.spawnSync(
      [process.execPath, path.join(base, 'cli.js'), ...args, '--json'],
      { cwd: root, env, timeout: 15_000 },
    )
    return { exitCode, result: JSON.parse(stdout.toString()) }
  }
  for (const source of ['version = 1\n[ports\n', 'version = 1\nprots = 1\n']) {
    writeFileSync(path.join(root, 'silo.toml'), source)
    for (const command of ['env', 'up', 'ci'])
      expect(answer(command, 'bad')).toMatchObject({
        exitCode: 1,
        result: { code: 'INVALID_CONFIG' },
      })
    expect(answer('status').result.slots.problem).toMatchObject({ code: 'INVALID_CONFIG' })
  }
}, 30_000)

test('large JSON results survive a reader that starts late', async () => {
  const root = path.join(base, 'large-output')
  mkdirSync(root)
  const source = 'version = 1\n[ports]\nTILT_PORT = "random"\n#' + 'x'.repeat(940_000) + '\n'
  writeFileSync(path.join(root, 'silo.toml'), source)
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: account,
    SILO_PORT_REGISTRY_DIR: path.join(account, 'registry'),
  }
  const command = [process.execPath, path.join(base, 'cli.js')]
  for (const args of [
    ['env', 'large-output', '--json'],
    ['status', '--json'],
  ]) {
    const proc = Bun.spawn([...command, ...args], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 45_000,
    })
    writeFileSync(path.join(root, `${args[0]}.pid`), String(proc.pid))
    const errors = new Response(proc.stderr).text()
    try {
      await Bun.sleep(2000)
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        errors,
      ])
      expect({ exitCode, stderr: exitCode === 0 ? '' : stderr }).toEqual({
        exitCode: 0,
        stderr: '',
      })
      const result = JSON.parse(stdout)
      expect(result.schemaVersion).toBe(1)
      expect(result.project.allocation.configSource).toBe(source)
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      await proc.exited
      await errors
    }
  }
  const down = Bun.spawn([...command, 'down', '--clean', '--json'], {
    cwd: root,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  })
  const [exitCode, stdout] = await Promise.all([down.exited, new Response(down.stdout).text()])
  expect(exitCode).toBe(0)
  expect(JSON.parse(stdout).project).toBeNull()
}, 120_000)

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`ci --json emits one complete result on ${signal} and status observes its dead launch without mutating ownership`, async () => {
    const root = path.join(base, signal)
    mkdirSync(root)
    writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
    const storePath = path.join(account, '.silo/leases.sqlite')
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: account,
      SILO_PORT_REGISTRY_DIR: path.join(account, 'registry'),
    }
    const command = [process.execPath, path.join(base, 'cli.js')]
    const proc = Bun.spawn([...command, 'ci', signal.toLowerCase(), '--json'], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    })
    writeFileSync(path.join(root, 'cli.pid'), String(proc.pid))
    const output = new Response(proc.stdout).text()
    const errors = new Response(proc.stderr).text()
    try {
      await waitFor(() => existsSync(path.join(root, 'ready')) || proc.exitCode !== null)
      if (proc.exitCode !== null)
        throw new Error(`CLI exited before Tilt: ${await output}\n${await errors}`)
      const launch = ProjectOperation.inspect(root, storePath)!.launches[0]!
      assert(launch.phase === 'running')
      proc.kill(signal)
      const [exitCode, stdout] = await withTimeout(
        {
          result: Promise.all([proc.exited, output]),
          cancel: () => {
            if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
          },
        },
        15_000,
        'interrupted CLI output',
      )
      expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal])
      await waitFor(() => processAbsent(launch.supervisorPid) && processAbsent(-launch.groupId))
      const before = ProjectOperation.inspect(root, storePath)!
      const bytes = readFileSync(storePath)
      const status = Bun.spawn([...command, 'status', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      })
      const [statusExit, statusOutput, statusErrors] = await Promise.all([
        status.exited,
        new Response(status.stdout).text(),
        new Response(status.stderr).text(),
      ])
      expect({ statusExit, statusErrors }).toEqual({ statusExit: 0, statusErrors: '' })
      const result = JSON.parse(statusOutput)
      expect(result.project).toEqual(before)
      expect(result.project.claims.length).toBeGreaterThan(0)
      expect(result.launchStatus).toMatchObject([
        {
          launchId: launch.id,
          state: 'completed',
          groupsAbsent: true,
          completion: { started: true, exitCode: 143 },
        },
      ])
      expect(result.cleanupRequired).toBe(true)
      expect(readFileSync(storePath)).toEqual(bytes)
      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, code: 'INTERRUPTED', signal })
      if (signal === 'SIGINT') {
        const db = new Database(storePath)
        const completion = before.completions.find((c) => c.launchId === launch.id)!
        const key = [before.projectId, before.generation, launch.id] as const
        try {
          db.query(
            'DELETE FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?',
          ).run(...key)
          const missing = Bun.spawn([...command, 'status', '--json'], {
            cwd: root,
            env,
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 15_000,
          })
          const missingResult = JSON.parse(await new Response(missing.stdout).text())
          expect(await missing.exited).toBe(0)
          expect(missingResult.launchStatus).toMatchObject([
            { state: 'terminated', groupsAbsent: true, completion: null },
          ])
          expect(missingResult.cleanupRequired).toBe(true)
          expect(missingResult.project.launches).toEqual(before.launches)
        } finally {
          db.query(
            'INSERT OR REPLACE INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)',
          ).run(...key, JSON.stringify(completion))
          db.close()
        }
      }
      const retry = Bun.spawn([...command, 'ci', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      })
      const [retryExit, retryOutput, retryErrors] = await Promise.all([
        retry.exited,
        new Response(retry.stdout).text(),
        new Response(retry.stderr).text(),
      ])
      expect(
        retryExit,
        `Retry exited ${retryExit}\nstdout: ${retryOutput}\nstderr: ${retryErrors}`,
      ).toBe(1)
      expect(JSON.parse(retryOutput)).toMatchObject({ code: 'CLEANUP_REQUIRED' })
      const recover = Bun.spawn([...command, 'down', '--clean', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      })
      const [recoverExit, recoverOutput, recoverErrors] = await Promise.all([
        recover.exited,
        new Response(recover.stdout).text(),
        new Response(recover.stderr).text(),
      ])
      if (recoverExit !== 0) throw new Error(`Recovery failed: ${recoverOutput}\n${recoverErrors}`)
      expect(recoverExit).toBe(0)
      expect(JSON.parse(recoverOutput).project).toBeNull()
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      await proc.exited
      await errors
      const launches = ProjectOperation.inspect(root, storePath)?.launches ?? []
      await waitFor(() =>
        launches.every(
          (l) =>
            l.phase !== 'running' || (processAbsent(l.supervisorPid) && processAbsent(-l.groupId)),
        ),
      )
    }
  }, 45_000)
}

for (const stage of ['setup', 'final-status'] as const) {
  test(`ci interruption during ${stage} emits one JSON object with the matching operation lifetime`, async () => {
    const root = path.join(base, stage)
    mkdirSync(root)
    writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
    const marker = stage === 'setup' ? 'setup-block' : 'delay-final-status'
    writeFileSync(path.join(root, marker), '')
    writeFileSync(path.join(root, 'quick-ci'), '')
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: account,
      SILO_PORT_REGISTRY_DIR: path.join(account, 'registry'),
    }
    const command = [process.execPath, path.join(base, 'cli.js')]
    const proc = Bun.spawn([...command, 'ci', stage, '--json'], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    })
    writeFileSync(path.join(root, 'cli.pid'), String(proc.pid))
    const output = new Response(proc.stdout).text()
    const errors = new Response(proc.stderr).text()
    try {
      const ready = stage === 'setup' ? 'setup-ready' : 'final-status-ready'
      await waitFor(() => existsSync(path.join(root, ready)) || proc.exitCode !== null)
      if (proc.exitCode !== null)
        throw new Error(`CLI exited before ${stage}: ${await output}\n${await errors}`)
      proc.kill('SIGTERM')
      const [exitCode, stdout] = await Promise.all([proc.exited, output])
      expect(exitCode).toBe(143)
      expect(JSON.parse(stdout)).toMatchObject({
        schemaVersion: 1,
        code: 'INTERRUPTED',
        signal: 'SIGTERM',
      })
      unlinkSync(path.join(root, marker))
      const status = Bun.spawn([...command, 'status', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 15_000,
      })
      const [statusExit, statusOutput] = await Promise.all([
        status.exited,
        new Response(status.stdout).text(),
      ])
      expect(statusExit).toBe(0)
      const result = JSON.parse(statusOutput)
      expect(result.operationOwnerAbsent).toBe(stage === 'setup')
      expect(result.cleanupRequired).toBe(false)
      if (stage === 'final-status') expect(result.project.operation).toBe(null)
      const retry = Bun.spawn([...command, 'ci', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      })
      const [retryExit, retryOutput, retryErrors] = await Promise.all([
        retry.exited,
        new Response(retry.stdout).text(),
        new Response(retry.stderr).text(),
      ])
      const retryDiagnostic = `Retry exited ${retryExit}\nstdout: ${retryOutput}\nstderr: ${retryErrors}`
      expect(retryExit, retryDiagnostic).toBe(0)
      expect(JSON.parse(retryOutput).project.operation).toBe(null)
      const down = Bun.spawn([...command, 'down', '--clean', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      })
      const [downExit, downOutput] = await Promise.all([
        down.exited,
        new Response(down.stdout).text(),
      ])
      if (downExit !== 0) throw new Error(downOutput)
      expect(JSON.parse(downOutput).project).toBeNull()
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
      await proc.exited
      await errors
      if (stage === 'setup' && existsSync(path.join(root, 'setup.pid'))) {
        await waitFor(() =>
          processAbsent(Number(readFileSync(path.join(root, 'setup.pid'), 'utf8'))),
        )
      }
    }
  }, 45_000)
}

for (const phase of ['hook', 'k3d-create', 'tilt'] as const) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    test(`up ${phase} stops its owned group on first ${signal}, reports interruption and recovers through down`, async () => {
      const root = path.join(base, `up-${phase}-${signal}`)
      mkdirSync(root)
      const extra =
        phase === 'hook'
          ? '[hooks]\npre-up = ["echo $$ > tool.pid; printf ready > ready; exec sleep 60"]\n'
          : phase === 'k3d-create'
            ? '[k3d]\nenabled = true\n'
            : ''
      if (phase === 'k3d-create') writeFileSync(path.join(root, 'block-k3d'), '')
      writeFileSync(
        path.join(root, 'silo.toml'),
        `version = 1\n${extra}[ports]\nTILT_PORT = "random"\n`,
      )
      const storePath = path.join(account, '.silo/leases.sqlite')
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: account,
        DOCKER_HOST: 'unix:///private-fixture.sock',
      }
      const command = [process.execPath, path.join(base, 'cli.js')]
      const proc = Bun.spawn([...command, 'up', `${phase}-${signal.toLowerCase()}`, '--json'], {
        cwd: root,
        env,
        detached: true,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 25_000,
      })
      writeFileSync(path.join(root, 'cli.pid'), String(proc.pid))
      const output = new Response(proc.stdout).text()
      const errors = new Response(proc.stderr).text()
      try {
        await waitFor(() => existsSync(path.join(root, 'ready')) || proc.exitCode !== null)
        if (proc.exitCode !== null)
          throw new Error(`Exited before ${phase}: ${await output}\n${await errors}`)
        const before = ProjectOperation.inspect(root, storePath)!
        const launch = before.launches.find(
          (l) =>
            l.kind ===
            (phase === 'hook'
              ? 'hook-pre-up'
              : phase === 'k3d-create'
                ? 'k3d-cluster-create'
                : 'tilt-up'),
        )!
        assert(launch.phase === 'running')
        const start = Date.now()
        process.kill(-proc.pid, signal)
        const [exitCode, stdout] = await withTimeout(
          {
            result: Promise.all([proc.exited, output]),
            cancel: () => {
              if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
            },
          },
          12_000,
          'up interrupt deadline',
        )
        expect(Date.now() - start).toBeLessThan(11_000)
        expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal])
        expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, code: 'INTERRUPTED', signal })
        expect(JSON.parse(stdout).message).toContain('silo down')
        await waitFor(() => processAbsent(launch.supervisorPid) && processAbsent(-launch.groupId))
        const after = ProjectOperation.inspect(root, storePath)!
        expect(after.claims).toEqual(before.claims)
        const status = Bun.spawn([...command, 'status', '--json'], {
          cwd: root,
          env,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 10_000,
        })
        const [statusCode, statusOutput] = await Promise.all([
          status.exited,
          new Response(status.stdout).text(),
        ])
        expect(statusCode).toBe(0)
        const { phase: recordedPhase, problem } = JSON.parse(statusOutput).project
        expect({ phase: recordedPhase, problem }).toEqual({
          phase: phase === 'tilt' ? 'retained' : 'cleanup-required',
          problem: JSON.parse(stdout).message,
        })
        const recover = Bun.spawn([...command, 'down', '--delete-cluster', '--clean', '--json'], {
          cwd: root,
          env,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 25_000,
        })
        const [recovered, recoveredOutput, recoveredErrors] = await Promise.all([
          recover.exited,
          new Response(recover.stdout).text(),
          new Response(recover.stderr).text(),
        ])
        expect(recovered, `${recoveredOutput}\n${recoveredErrors}`).toBe(0)
        expect(JSON.parse(recoveredOutput).project).toBeNull()
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
        await proc.exited
        await errors
        await waitFor(() =>
          (ProjectOperation.inspect(root, storePath)?.launches ?? []).every(
            (l) =>
              l.phase !== 'running' ||
              (processAbsent(l.supervisorPid) && processAbsent(-l.groupId)),
          ),
        )
      }
    }, 45_000)
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`down cancelled probe reports ${signal} as INTERRUPTED and retains claims until retry`, async () => {
    const root = path.join(base, `down-probe-${signal}`)
    mkdirSync(root)
    writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: account,
      DOCKER_HOST: 'unix:///private-fixture.sock',
    }
    const command = [process.execPath, path.join(base, 'cli.js')]
    const invoke = async (args: string[]) => {
      const proc = Bun.spawn([...command, ...args, '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 20_000,
      })
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      expect(exitCode, stdout + stderr).toBe(0)
      return JSON.parse(stdout)
    }
    writeFileSync(path.join(root, 'quick-ci'), '')
    await invoke(['ci', `probe-${signal.toLowerCase()}`])
    const before = await invoke(['status'])
    writeFileSync(path.join(root, 'cancel-probe'), '')
    const proc = Bun.spawn([...command, 'down', '--delete-cluster', '--clean', '--json'], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 20_000,
    })
    writeFileSync(path.join(root, 'cli.pid'), String(proc.pid))
    const output = new Response(proc.stdout).text()
    const errors = new Response(proc.stderr).text()
    try {
      await waitFor(() => existsSync(path.join(root, 'probe-ready')) || proc.exitCode !== null)
      if (proc.exitCode !== null)
        throw new Error(`Exited before probe: ${await output}\n${await errors}`)
      process.kill(-proc.pid, signal)
      const [exitCode, stdout] = await Promise.all([proc.exited, output])
      expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal])
      expect(JSON.parse(stdout)).toMatchObject({ code: 'INTERRUPTED', signal })
      expect(stdout).not.toContain('ENGINE_UNAVAILABLE')
      const status = await invoke(['status'])
      expect(status.project.claims).toEqual(before.project.claims)
      expect(status.project.phase).toBe('cleanup-required')
      expect(status.project.problem).toContain('interrupted')
      expect(status.project.problem).not.toContain('ENGINE_UNAVAILABLE')
      unlinkSync(path.join(root, 'cancel-probe'))
      const recovered = await invoke(['down', '--delete-cluster', '--clean'])
      expect(recovered.project).toBeNull()
      await waitFor(() => processAbsent(Number(readFileSync(path.join(root, 'probe.pid'), 'utf8'))))
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      await proc.exited
      await errors
    }
  }, 45_000)
}

test('up interrupted before final status emission cannot select a success result', async () => {
  const root = path.join(base, 'up-final-status')
  mkdirSync(root)
  writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
  writeFileSync(path.join(root, 'quick-ci'), '')
  writeFileSync(path.join(root, 'delay-final-status'), '')
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account }
  const proc = Bun.spawn(
    [process.execPath, path.join(base, 'cli.js'), 'up', 'up-final-status', '--json'],
    { cwd: root, env, detached: true, stdout: 'pipe', stderr: 'pipe', timeout: 15_000 },
  )
  writeFileSync(path.join(root, 'cli.pid'), String(proc.pid))
  const output = new Response(proc.stdout).text()
  const errors = new Response(proc.stderr).text()
  try {
    await waitFor(() => existsSync(path.join(root, 'final-status-ready')) || proc.exitCode !== null)
    if (proc.exitCode !== null)
      throw new Error(`Exited before status: ${await output}\n${await errors}`)
    proc.kill('SIGTERM')
    const [exitCode, stdout] = await Promise.all([proc.exited, output])
    expect(exitCode).toBe(143)
    expect(JSON.parse(stdout)).toMatchObject({ code: 'INTERRUPTED', signal: 'SIGTERM' })
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    await proc.exited
    await errors
  }
}, 20_000)

for (const startup of ['interrupted', 'running'] as const) {
  test(`down after ${startup === 'interrupted' ? 'a startup interrupted before Tilt' : 'a running up'} reports only what it stopped, and up reports each export once`, async () => {
    const root = path.join(base, `progress-${startup}`)
    mkdirSync(root)
    const hook =
      startup === 'interrupted' ? '[hooks]\npre-up = ["printf ready > ready; exec sleep 60"]\n' : ''
    writeFileSync(
      path.join(root, 'silo.toml'),
      `version = 1\n${hook}[ports]\nTILT_PORT = "random"\n`,
    )
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      HOME: account,
      DOCKER_HOST: 'unix:///private-fixture.sock',
    }
    const command = [process.execPath, path.join(base, 'cli.js')]
    const progress = (text: string) => text.split('\n').filter((line) => line.startsWith('silo '))
    const exported = [
      `silo info: Generated env file at ${path.join(realpathSync(root), '.localnet.env')}`,
      'silo info: Wrote lockfile',
    ]
    const up = Bun.spawn([...command, 'up', `progress-${startup}`], {
      cwd: root,
      env,
      detached: true,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 25_000,
    })
    const output = new Response(up.stdout).text()
    const errors = new Response(up.stderr).text()
    try {
      await waitFor(() => existsSync(path.join(root, 'ready')) || up.exitCode !== null)
      if (up.exitCode !== null) throw new Error(`up exited early: ${await output}\n${await errors}`)
      if (startup === 'interrupted') {
        process.kill(-up.pid, 'SIGINT')
        expect(await up.exited).toBe(130)
      }
      const down = Bun.spawn([...command, 'down'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 25_000,
      })
      const [downExit, downOutput, downErrors] = await Promise.all([
        down.exited,
        new Response(down.stdout).text(),
        new Response(down.stderr).text(),
      ])
      expect(downExit, downErrors).toBe(0)
      const stopped = startup === 'interrupted' ? 'Nothing was running' : 'Stopped'
      expect(progress(downOutput)).toEqual([
        ...exported,
        `silo info: ${stopped}; ports and names stay reserved until down --clean.`,
      ])
      expect(await up.exited).toBe(startup === 'interrupted' ? 130 : 0)
      expect(progress(await output).filter((line) => exported.includes(line))).toEqual(exported)
      const clean = Bun.spawn([...command, 'down', '--clean', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 25_000,
      })
      expect(await clean.exited).toBe(0)
    } finally {
      if (up.exitCode === null && up.signalCode === null) process.kill(-up.pid, 'SIGKILL')
      await up.exited
      await errors
    }
  }, 45_000)
}

const cleanLocalEnv = (binDir: string, homeDir: string): Record<string, string | undefined> => {
  const next: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: homeDir,
    DOCKER_HOST: 'unix:///private-fixture.sock',
  }
  delete next.CI
  delete next.GITHUB_ACTIONS
  delete next.GITHUB_ENV
  return next
}

test('a cleaned checkout keeps its ports and name, and a project of silo 1.4 with other disk numbers still opens', () => {
  const root = path.join(base, 'disposable')
  mkdirSync(root)
  writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
  const invoke = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, path.join(base, 'cli.js'), ...args, '--json'], {
      cwd: root,
      env: cleanLocalEnv(bin, account),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
    })
    return { exitCode: result.exitCode, value: JSON.parse(result.stdout.toString()) }
  }
  const first = invoke('env')
  expect(first.exitCode).toBe(0)
  const files = ['.localnet.env', '.silo.lock'].map((file) => path.join(root, file))
  const contents = files.map((file) => readFileSync(file, 'utf8'))
  for (const file of files) unlinkSync(file)
  storeAsRelease14(path.join(account, '.silo/leases.sqlite'))

  const again = invoke('env')
  expect(again.exitCode).toBe(0)
  expect(again.value).toMatchObject({
    changed: true,
    project: { projectId: first.value.project.projectId, generation: 1 },
  })
  expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(contents)
  expect(invoke('env').value.changed).toBe(false)
  for (const file of files) unlinkSync(file)
  expect(invoke('down', '--clean')).toMatchObject({ exitCode: 0, value: { project: null } })
}, 45_000)

test('61 worktrees stored by silo 1.4 are converted at once without busy failures', async () => {
  const burstBase = mkdtempSync(path.join(os.tmpdir(), 'silo-burst-61-'))
  const burstAccount = path.join(burstBase, 'account')
  mkdirSync(burstAccount)
  try {
    const built = await Bun.build({
      entrypoints: [path.resolve(import.meta.dir, '../cli.ts')],
      target: 'bun',
      outdir: burstBase,
      plugins: [privateAccount(burstAccount)],
    })
    if (!built.success) throw new AggregateError(built.logs, 'Burst CLI build failed')
    const burstStore = path.join(burstAccount, '.silo/leases.sqlite')
    const env = cleanLocalEnv(bin, burstAccount)
    const count = 61
    const roots: string[] = []
    for (let i = 0; i < count; i++) {
      const root = path.join(burstBase, `wt-${i}`)
      mkdirSync(root)
      writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nTILT_PORT = "random"\n')
      roots.push(root)
      const res = Bun.spawnSync(
        [process.execPath, path.join(burstBase, 'cli.js'), 'env', `wt-${i}`, '--json'],
        {
          cwd: root,
          env,
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 15_000,
        },
      )
      expect(res.exitCode, `setup wt-${i}: ${res.stderr.toString()}`).toBe(0)
    }
    storeAsRelease14(burstStore)

    const startMs = Date.now()
    const procs = roots.map((root) =>
      Bun.spawn([process.execPath, path.join(burstBase, 'cli.js'), 'env', '--json'], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      }),
    )
    const results = await Promise.all(
      procs.map(async (proc, i) => {
        const exitCode = await proc.exited
        const elapsedMs = Date.now() - startMs
        return {
          i,
          exitCode,
          elapsedMs,
          stdout: await new Response(proc.stdout).text(),
          stderr: await new Response(proc.stderr).text(),
        }
      }),
    )
    const failures = results.filter((r) => r.exitCode !== 0)
    expect(failures).toEqual([])
    const slowestMs = Math.max(...results.map((r) => r.elapsedMs))
    expect(slowestMs).toBeLessThan(30_000)
    const db = new Database(burstStore, { readonly: true })
    try {
      const stale = db
        .query<{ count: number }, [string]>(
          'SELECT count(*) AS count FROM projects WHERE retired = 0 AND physical_root NOT LIKE ?',
        )
        .get('path:%')!.count
      expect(stale).toBe(0)
    } finally {
      db.close()
    }
  } finally {
    rmSync(burstBase, { recursive: true })
  }
}, 120_000)

test('ci reports a program on a project port, and on the next start that it did not check the port', async () => {
  // Only macOS looks for listeners. This build looks on every platform.
  let looksEverywhere = false
  const everyPlatform: Bun.BunPlugin = {
    name: 'listener-check-on-every-platform',
    setup(build) {
      build.onLoad({ filter: /\/commands\/prepare\.ts$/ }, async (args) => {
        const source = await Bun.file(args.path).text()
        const contents = source.replace(/process\.platform === ['"]darwin['"]/, 'true')
        looksEverywhere = contents !== source
        return { contents, loader: 'ts' }
      })
    },
  }
  const outdir = path.join(base, 'listener-check')
  const build = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, '../cli.ts')],
    target: 'bun',
    outdir,
    plugins: [privateAccount(account), everyPlatform],
  })
  if (!build.success) throw new AggregateError(build.logs, 'Private CLI build failed')
  const root = path.join(base, 'listener')
  mkdirSync(root)
  writeFileSync(
    path.join(root, 'silo.toml'),
    'version = 1\n[ports]\nTILT_PORT = "random"\nAPP_PORT = "random"\n',
  )
  writeFileSync(path.join(root, 'quick-ci'), '')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: account,
    CI: 'false',
    GITHUB_ACTIONS: 'false',
  }
  const silo = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, path.join(outdir, 'cli.js'), ...args, '--json'], {
      cwd: root,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { exitCode, result: JSON.parse(stdout), stderr }
  }
  const reserved = await silo('env', 'listener')
  const { allocation } = reserved.result.project
  const port: number = allocation.state.ports.APP_PORT
  expect(reserved.result).not.toHaveProperty('portCheck')

  const program = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } })
  try {
    // This start leaves a running container that publishes the port, although the program still holds it.
    writeFileSync(
      path.join(root, 'planned-container'),
      JSON.stringify({
        name: `${allocation.state.identity.composeName}-web-1`,
        port: String(port),
        compose: allocation.state.identity.composeName,
      }),
    )
    const started = await silo('ci')
    expect(started.exitCode, JSON.stringify(started.result)).toBe(0)
    expect(started.result.portCheck).toEqual({
      complete: true,
      listeners: [{ name: 'APP_PORT', port }],
      unchecked: [],
    })
    expect(started.stderr).toContain(`Another program may already be using APP_PORT (${port})`)

    const skipped = { complete: true, listeners: [], unchecked: [{ name: 'APP_PORT', port }] }
    const again = await silo('ci')
    expect(again.exitCode, JSON.stringify(again.result)).toBe(0)
    expect(again.result.portCheck).toEqual(skipped)
    expect(again.stderr).not.toContain('silo warn')

    unlinkSync(path.join(root, 'quick-ci'))
    writeFileSync(path.join(root, 'failing-ci'), '')
    const failed = await silo('ci')
    expect(failed.exitCode).toBe(1)
    expect(failed.result).toMatchObject({ code: 'COMMAND_FAILED', portCheck: skipped })
  } finally {
    program.stop(true)
  }
  expect(looksEverywhere).toBe(true)
}, 60_000)
