import { expect } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { privateAccount } from '../../core/fixtures/private_account'
import { objects } from './docker'

/**
 * An account and an engine of its own for each test, so that prune sees no
 * other test's projects. The stand-ins must be installed in `base/bin`.
 */
export const createWorld = async (base: string, label: string) => {
  const home = path.join(base, label)
  const account = path.join(home, 'account')
  mkdirSync(account, { recursive: true })
  const build = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, '../../cli.ts')],
    target: 'bun',
    outdir: path.join(home, 'silo'),
    plugins: [privateAccount(account)],
  })
  if (!build.success) throw new AggregateError(build.logs, 'Private CLI build failed')
  const engine = path.join(home, 'engine')
  const storePath = path.join(account, '.silo/leases.sqlite')
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${path.join(base, 'bin')}:${process.env.PATH}`,
    HOME: account,
    SILO_FAKE_DOCKER: engine,
    DOCKER_HOST: 'unix:///private-fixture.sock',
    CI: 'false',
    GITHUB_ACTIONS: 'false',
  }
  for (const name of Object.keys(env))
    if (/^(COMPOSE_|K3D_|SILO_PROFILE$|TILT_PORT$)/.test(name)) delete env[name]
  const command = [process.execPath, path.join(home, 'silo/cli.js')]
  const project = (name: string, { k3d = false, extra = '' } = {}) => {
    const root = path.join(home, name)
    mkdirSync(root)
    writeFileSync(
      path.join(root, 'silo.toml'),
      `version = 1\n${extra}${k3d ? '[k3d]\nenabled = true\n' : ''}[ports]\nTILT_PORT = "random"\n`,
    )
    writeFileSync(path.join(root, 'quick-ci'), '')
    writeFileSync(
      path.join(root, 'planned-container'),
      JSON.stringify({ name: `localnet-${name}-web-1`, compose: `localnet-${name}` }),
    )
    return root
  }
  const silo = async (root: string, ...args: string[]) => {
    const proc = Bun.spawn([...command, ...args, '--json'], {
      cwd: root,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 40_000,
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    return { exitCode, result: JSON.parse(stdout), stderr }
  }
  const ok = async (root: string, ...args: string[]) => {
    const outcome = await silo(root, ...args)
    expect(outcome.exitCode, JSON.stringify(outcome)).toBe(0)
    return outcome.result
  }
  /** Starts silo in the background and waits until a stand-in reports that it is busy. */
  const busy = async (root: string, ...args: string[]) => {
    const proc = Bun.spawn([...command, ...args], {
      cwd: root,
      env,
      detached: true,
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const deadline = Date.now() + 20_000
    while (!existsSync(path.join(root, 'ready'))) {
      if (proc.exitCode !== null || Date.now() > deadline)
        throw new Error(`silo ended early: ${await new Response(proc.stderr).text()}`)
      await Bun.sleep(20)
    }
    return proc
  }
  const names = () =>
    objects(engine)
      .map(({ kind, name }) => `${kind}/${name}`)
      .sort()
  return { home, engine, storePath, env, command, project, silo, ok, busy, names }
}
