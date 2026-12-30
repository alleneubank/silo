import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { Database } from 'bun:sqlite'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ProjectOperation, digest, openDatabase, processAbsent } from './lease_store'
import { SlotQueue } from './slot_store'
import { prepareFileTarget } from './file_target'
import { ENV_FILE_MARK, markKubeconfig } from './generated_file'
import { appendGithubEnv, writeEnvAndLockfile } from './env'
import { runOwnedCommand, startOwnedCommand } from './owned_command'
import type { Allocation, Claim } from './lease_types'
import { storeAsRelease14 } from './fixtures/release_1_4'

let base: string
let storePath: string
let legacyInputs: { accountHome: string; home: string; registryDir: undefined }

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'silo-leases-'))
  storePath = path.join(base, 'store', 'leases.sqlite')
  legacyInputs = {
    accountHome: path.join(base, 'account'),
    home: path.join(base, 'home'),
    registryDir: undefined,
  }
})
afterEach(() => rmSync(base, { recursive: true }))

test('a read rolls back what a crashed writer left half written, and writes nothing itself', () => {
  openDatabase(storePath, false).close()
  const writer = new Database(storePath)
  const fill = (table: string) => {
    for (let row = 0; row < 500; row++)
      writer.query(`INSERT INTO ${table} VALUES (?)`).run('x'.repeat(2000))
  }
  writer.exec('CREATE TABLE committed (value); BEGIN')
  fill('committed')
  // A tiny cache makes SQLite write to the store before the commit.
  writer.exec(
    "COMMIT; PRAGMA cache_size = 1; PRAGMA cache_spill = 1; BEGIN; UPDATE committed SET value = value || 'y'; CREATE TABLE unfinished (value)",
  )
  fill('unfinished')
  const crashed = path.join(base, 'crashed.sqlite')
  copyFileSync(storePath, crashed)
  copyFileSync(`${storePath}-journal`, `${crashed}-journal`)
  writer.exec('ROLLBACK')
  writer.close()
  expect(readFileSync(`${crashed}-journal`)[0], 'SQLite sees a journal to roll back').not.toBe(0)

  const db = openDatabase(crashed, true)
  expect(
    db.query('SELECT count(*) AS rows, max(length(value)) AS longest FROM committed').get(),
  ).toEqual({ rows: 500, longest: 2000 })
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'unfinished'").get()).toBeNull()
  expect(() => db.exec('DELETE FROM committed')).toThrow('readonly')
  db.close()
  expect(existsSync(`${crashed}-journal`)).toBe(false)
})

test('a store without content yet counts as no store, and a foreign one is refused', async () => {
  const root = project('dev')
  const missing = '00000000-0000-4000-8000-000000000000'
  mkdirSync(path.dirname(storePath))
  writeFileSync(storePath, '')
  expect(ProjectOperation.inspect(root, storePath)).toBeNull()
  expect(ProjectOperation.listAllocated(storePath)).toEqual([])
  expect(ProjectOperation.pruneIdle(storePath)).toEqual([])
  expect(SlotQueue.inspect(storePath)).toEqual([])
  expect(await ProjectOperation.openExisting(root, { storePath, legacyInputs })).toBeNull()
  expect(() => ProjectOperation.openMissing(missing, storePath)).toThrow(
    'No allocated project lease',
  )
  expect(readFileSync(storePath, 'utf8')).toBe('')

  const foreign = new Database(storePath)
  foreign.exec('CREATE TABLE theirs (value); DROP TABLE theirs')
  foreign.close()
  expect(() => ProjectOperation.inspect(root, storePath)).toThrow('LEASE_STORE_UNAVAILABLE')
})

const project = (name: string): string => {
  const root = path.join(base, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'silo.toml'), 'version = 1\n[ports]\nAPP_PORT = 3000\n')
  return root
}

const allocation = (root: string, name: string, port = 3000): Allocation => ({
  state: {
    name,
    ports: { APP_PORT: port },
    createdAt: '2026-01-01T00:00:00Z',
    k3dClusterCreated: false,
    identity: {
      name,
      prefix: 'localnet',
      composeName: `localnet-${name}`,
      dockerNetwork: `localnet-${name}`,
      volumePrefix: `localnet-${name}`,
      containerPrefix: `localnet-${name}-`,
      hosts: { APP_HOST: `${name}.localhost` },
    },
  },
  configPath: path.join(root, 'silo.toml'),
  configSource: 'version = 1\n[ports]\nAPP_PORT = 3000\n',
  fingerprint: 'fixture',
  urls: {},
  k3dArgs: [],
  hostOrder: ['APP_HOST'],
  portOrder: ['APP_PORT'],
  urlOrder: [],
  engine: null,
  lifecycle: { start: null, cleanup: null },
})
const generated = (text: string): string => `${ENV_FILE_MARK}\n${text}`
const kubeconfig = markKubeconfig('apiVersion: v1\nkind: Config\n')
const targets = (root: string) => [
  { role: 'env' as const, target: prepareFileTarget(root, '.localnet.env', 'env') },
  { role: 'lock' as const, target: prepareFileTarget(root, '.silo.lock', 'lock') },
  { role: 'config' as const, target: prepareFileTarget(root, 'silo.toml', 'config') },
]
const open = (root: string) => ProjectOperation.open(root, { storePath, legacyInputs })
const claims = (name: string, port: number): Claim[] => [
  { domain: 'instance-name', resource: name },
  { domain: 'host-port', resource: String(port) },
]

const withCompletionWriter = async (root: string, observe: () => void): Promise<void> => {
  const script =
    'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1]); db.exec("PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE"); console.log("locked"); await Bun.stdin.stream().getReader().read(); db.exec("COMMIT"); db.close();'
  const writer = Bun.spawn([process.execPath, '-e', script, storePath], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
    timeout: 15_000,
  })
  writeFileSync(path.join(root, 'writer.pid'), String(writer.pid))
  const errors = new Response(writer.stderr).text()
  try {
    const ready = await writer.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toBe('locked\n')
    expect(writer.exitCode).toBe(null)
    const started = performance.now()
    observe()
    const elapsedMs = performance.now() - started
    expect(
      elapsedMs,
      'completion observation must return while the writer holds its lock, well before the 5 s store timeout',
    ).toBeLessThan(1000)
    expect(writer.exitCode).toBe(null)
    expect(writer.signalCode).toBe(null)
  } finally {
    void writer.stdin.end()
    expect({ exitCode: await writer.exited, stderr: await errors }).toEqual({
      exitCode: 0,
      stderr: '',
    })
  }
}

describe('atomic account leases', () => {
  test('a locked completion observation leaves the active operation usable after the writer releases', async () => {
    const root = project('completion-contention')
    const owner = await open(root)
    const key = {
      storePath,
      projectId: owner.projectId,
      generation: owner.generation,
      launchId: '00000000-0000-4000-8000-000000000001',
    }
    try {
      await withCompletionWriter(root, () => {
        expect(() => ProjectOperation.readExecutorCompletion(key)).toThrow()
      })
      expect(owner.current()).toBe(null)
      expect(ProjectOperation.readExecutorCompletion(key)).toBe(null)
      owner.finish()
      expect(ProjectOperation.readExecutorCompletion(key)).toBe(null)
      const next = await open(root)
      try {
        expect(ProjectOperation.readExecutorCompletion(key)).toBe(null)
        expect(next.current()).toBe(null)
      } finally {
        next.finish()
      }
      expect(ProjectOperation.inspect(root, storePath)?.operation).toBe(null)
    } finally {
      owner.finish()
    }
  }, 30_000)

  test('a completion observation yields no fact with two active operations and leaves both usable', async () => {
    const firstRoot = project('completion-first')
    const secondRoot = project('completion-second')
    const first = await open(firstRoot)
    const second = await open(secondRoot)
    const key = {
      storePath,
      projectId: first.projectId,
      generation: first.generation,
      launchId: '00000000-0000-4000-8000-000000000001',
    }
    try {
      await withCompletionWriter(firstRoot, () => {
        expect(ProjectOperation.readExecutorCompletion(key)).toBe(null)
      })
      expect(first.current()).toBe(null)
      expect(second.current()).toBe(null)
    } finally {
      try {
        first.finish()
      } finally {
        second.finish()
      }
    }
    expect(ProjectOperation.inspect(firstRoot, storePath)?.operation).toBe(null)
    expect(ProjectOperation.inspect(secondRoot, storePath)?.operation).toBe(null)
  }, 30_000)

  test('existing-only acquisition never creates a missing store or project', async () => {
    const known = project('known')
    const unknown = project('unknown')
    expect(await ProjectOperation.openExisting(known, { storePath, legacyInputs })).toBe(null)
    expect(existsSync(storePath)).toBe(false)
    const owner = await open(known)
    const projectId = owner.projectId
    owner.finish()
    expect(await ProjectOperation.openExisting(unknown, { storePath, legacyInputs })).toBe(null)
    expect(ProjectOperation.inspect(unknown, storePath)).toBe(null)
    const reopened = await ProjectOperation.openExisting(known, { storePath, legacyInputs })
    expect(reopened?.projectId).toBe(projectId)
    reopened?.finish()
  })

  test.each([1, 2])(
    'unsupported proposal store format %s is refused without changing its bytes',
    async (version) => {
      const root = project('old-format')
      const op = await open(root)
      op.finish()
      const db = new Database(storePath)
      db.exec(`PRAGMA user_version = ${version}`)
      db.close()
      const before = readFileSync(storePath)
      await expect(open(root)).rejects.toThrow('LEASE_STORE_UNAVAILABLE')
      expect(() => ProjectOperation.inspect(root, storePath)).toThrow('LEASE_STORE_UNAVAILABLE')
      expect(readFileSync(storePath)).toEqual(before)
    },
  )

  test('export parent preparation never creates or enters a legacy registry tree', async () => {
    const root = project('a')
    const registryDir = path.join(root, 'registry')
    const op = await ProjectOperation.open(root, {
      storePath,
      legacyInputs: { ...legacyInputs, registryDir },
    })
    try {
      expect(() => op.prepareTarget(root, 'registry/subdir/output.env', 'env')).toThrow(
        'PATH_CONFLICT',
      )
      expect(() => op.prepareTarget(root, 'REGISTRY/output.env', 'env')).toThrow('PATH_CONFLICT')
      expect(existsSync(registryDir)).toBe(false)
      expect(existsSync(path.join(root, 'REGISTRY'))).toBe(false)
    } finally {
      op.finish()
    }
  })
  test('two allocators probing the same port cannot commit duplicate claims or a partial name', async () => {
    const a = project('a')
    const b = project('b')
    const first = await open(a)
    const second = await open(b)
    try {
      // Both have observed the same unclaimed default, before either insert.
      expect(first.excludedPorts().has(3000)).toBe(false)
      expect(second.excludedPorts().has(3000)).toBe(false)
      first.allocate(allocation(a, 'a'), claims('a', 3000), targets(a))
      expect(() => second.allocate(allocation(b, 'b'), claims('b', 3000), targets(b))).toThrow(
        'PORT_CLAIM_CONFLICT',
      )
      expect(ProjectOperation.inspect(b, storePath)?.claims).toEqual([])
      second.allocate(allocation(b, 'b', 49152), claims('b', 49152), targets(b))
      expect(ProjectOperation.inspect(a, storePath)?.allocation?.state.ports).toEqual({
        APP_PORT: 3000,
      })
      expect(ProjectOperation.inspect(b, storePath)?.allocation?.state.ports).toEqual({
        APP_PORT: 49152,
      })
    } finally {
      first.finish()
      second.finish()
    }
  })

  test("a peer's inspection and clean cannot release or rewrite another root", async () => {
    const a = project('a')
    const b = project('b')
    const first = await open(a)
    first.allocate(allocation(a, 'a'), claims('a', 3000), targets(a))
    first.file('env').publish(generated('a sentinel\n'))
    first.finish()
    const before = ProjectOperation.inspect(a, storePath)
    const bytes = readFileSync(storePath)
    expect(ProjectOperation.inspect(b, storePath)).toBe(null)
    expect(readFileSync(storePath)).toEqual(bytes)
    const peer = await open(b)
    peer.allocate(allocation(b, 'b', 3001), claims('b', 3001), targets(b))
    peer.retire()
    peer.finish()
    expect(ProjectOperation.inspect(a, storePath)).toEqual(before)
    expect(readFileSync(path.join(a, '.localnet.env'), 'utf8')).toBe(generated('a sentinel\n'))
  })

  test('store-leaf symlinks permit read-only inspection without changing bytes and refuse writers', async () => {
    const root = project('a')
    const owner = await open(root)
    owner.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
    owner.finish()
    const alias = path.join(base, 'store-alias.sqlite')
    symlinkSync(storePath, alias)
    const before = readFileSync(storePath)
    const expected = ProjectOperation.inspect(root, storePath)
    expect(ProjectOperation.inspect(root, alias)).toEqual(expected)
    expect(readFileSync(storePath)).toEqual(before)
    await expect(ProjectOperation.open(root, { storePath: alias, legacyInputs })).rejects.toThrow(
      'LEASE_STORE_UNAVAILABLE',
    )
    expect(readFileSync(storePath)).toEqual(before)
  })

  test('root symlinks share one operation, and a finished capability is fenced', async () => {
    const root = project('a')
    const alias = path.join(base, 'alias')
    symlinkSync(root, alias)
    const op = await open(root)
    await expect(open(alias)).rejects.toThrow('BUSY')
    op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
    op.finish()
    expect(() => op.beginStart()).toThrow('Operation has closed')
    expect(ProjectOperation.inspect(alias, storePath)?.projectId).toBe(
      ProjectOperation.inspect(root, storePath)?.projectId,
    )
  })

  test('prefix overlap refuses even when the exact namespace keys differ', async () => {
    const a = project('a')
    const b = project('b')
    const first = await open(a)
    const second = await open(b)
    try {
      first.allocate(
        allocation(a, 'a'),
        [{ domain: 'container', resource: 'localnet-a-', prefix: true }],
        targets(a),
      )
      expect(() =>
        second.allocate(
          allocation(b, 'b'),
          [{ domain: 'container', resource: 'localnet-a-child-', prefix: true }],
          targets(b),
        ),
      ).toThrow('NAME_CONFLICT')
    } finally {
      first.finish()
      second.finish()
    }
  })

  test('same-name and cross-role file aliases refuse, leaving the peer bytes intact', async () => {
    const a = project('a')
    const b = project('a/nested')
    const first = await open(a)
    const second = await open(b)
    try {
      first.allocate(allocation(a, 'a'), claims('a', 3000), [
        ...targets(a),
        { role: 'kubeconfig', target: prepareFileTarget(a, 'nested/Kubeconfig', 'kubeconfig') },
      ])
      first.file('kubeconfig').publish(kubeconfig)
      expect(() => second.allocate(allocation(b, 'b'), claims('a', 3001), targets(b))).toThrow(
        'NAME_CONFLICT',
      )
      expect(() =>
        second.allocate(allocation(b, 'b'), claims('b', 3001), [
          ...targets(b).filter((t) => t.role !== 'env'),
          { role: 'env', target: prepareFileTarget(b, 'kubeconfig', 'env') },
        ]),
      ).toThrow('PATH_CONFLICT')
      expect(readFileSync(path.join(b, 'Kubeconfig'), 'utf8')).toBe(kubeconfig)
      expect(ProjectOperation.inspect(b, storePath)?.claims).toEqual([])
    } finally {
      first.finish()
      second.finish()
    }
  })

  test('files silo did not generate are refused without alteration', async () => {
    const root = project('a')
    writeFileSync(path.join(root, '.localnet.env'), 'foreign\n')
    const op = await open(root)
    try {
      expect(() => op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))).toThrow(
        'PATH_CONFLICT',
      )
      expect(readFileSync(path.join(root, '.localnet.env'), 'utf8')).toBe('foreign\n')
      expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual([])
    } finally {
      op.finish()
    }
  })

  test('a supervisor that refuses startup reports its diagnostic without executing the tool', async () => {
    const root = project('a')
    const op = await open(root)
    const bin = path.join(base, 'bin')
    mkdirSync(bin)
    const supervisor = path.join(bin, 'janitor')
    writeFileSync(
      supervisor,
      '#!/bin/sh\necho "supervisor fixture: no runtime configured" >&2\nexit 78\n',
    )
    chmodSync(supervisor, 0o755)
    const canary = path.join(root, 'must-not-exist')
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      await expect(
        startOwnedCommand(op, ['/bin/sh', '-c', 'printf executed > must-not-exist'], {
          kind: 'refused-supervisor',
          timeoutMs: 5000,
          env: { SILO_JANITOR: supervisor },
        }),
      ).rejects.toMatchObject({
        code: 'LAUNCH_FAILED',
        message: expect.stringContaining('supervisor fixture: no runtime configured'),
        details: expect.objectContaining({ supervisorExitCode: 78 }),
      })
      expect(existsSync(canary)).toBe(false)
      expect(op.launches()).toMatchObject([{ phase: 'planned' }])
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({
        domain: 'host-port',
        resource: '3000',
      })
    } finally {
      op.finish()
    }
  })

  test('a journaled completion ends the command, with its exit code and output, when its supervisor outlives the executor', async () => {
    const root = project('a')
    const op = await open(root)
    const bin = path.join(base, 'bin')
    mkdirSync(bin)
    // Reproduces Janitor 0.3.1 on macOS: it can consume its one-shot child-exit
    // event before the exit is observable, then wait until its owner dies.
    writeFileSync(
      path.join(bin, 'janitor'),
      [
        '#!/usr/bin/perl',
        'shift @ARGV while @ARGV && $ARGV[0] ne "--"; shift @ARGV;',
        'my $child = fork(); if ($child == 0) { setpgrp(0, 0); exec @ARGV; exit 127; }',
        'waitpid($child, 0); my $status = $? >> 8;',
        '$SIG{TERM} = sub { exit $status };',
        'sleep 120; exit 70;',
      ].join('\n'),
    )
    chmodSync(path.join(bin, 'janitor'), 0o755)
    const ran = path.join(root, 'ran')
    let running: Awaited<ReturnType<typeof startOwnedCommand>> | undefined
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      running = await startOwnedCommand(op, ['/bin/sh', '-c', `printf tool-done; touch '${ran}'`], {
        kind: 'parked-supervisor',
        timeoutMs: 120_000,
        env: { SILO_JANITOR: path.join(bin, 'janitor') },
      })
      const deadline = Date.now() + 10_000
      while (!existsSync(ran)) {
        assert(Date.now() < deadline, 'tool did not run')
        await Bun.sleep(20)
      }
      // This store uses the parent journal, so the test writes the executor's
      // fact. It records a failure the parked supervisor's own exit cannot show.
      const db = new Database(storePath)
      try {
        db.query(
          'INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)',
        ).run(
          op.projectId,
          op.generation,
          running.launch.id,
          JSON.stringify({
            projectId: op.projectId,
            generation: op.generation,
            launchId: running.launch.id,
            leaderPid: running.launch.leaderPid,
            groupId: running.launch.groupId,
            started: true,
            exitCode: 3,
            completedAt: new Date().toISOString(),
          }),
        )
      } finally {
        db.close()
      }
      const result = await running.exited
      expect(result.exitCode).toBe(3)
      expect(result.stdout).toBe('tool-done')
      expect(processAbsent(running.launch.supervisorPid)).toBe(true)
    } finally {
      running?.stop()
      op.finish()
    }
  }, 30_000)

  test('an until-stop command outlives the operation that started it, then stops and reconciles', async () => {
    const root = project('a')
    let op = await open(root)
    const started = path.join(root, 'started')
    let running: Awaited<ReturnType<typeof startOwnedCommand>> | undefined
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      running = await startOwnedCommand(
        op,
        ['/bin/sh', '-c', `touch '${started}'; exec sleep 60`],
        { kind: 'tilt-up', timeoutMs: null, capture: false },
      )
      const deadline = Date.now() + 10_000
      while (!existsSync(started)) {
        assert(Date.now() < deadline, 'tool did not run')
        await Bun.sleep(20)
      }
      op.finish()
      let settled = false
      running.exited.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      // Spans the completion poll's backoff from 50 ms up to its 1 s ceiling.
      await Bun.sleep(3000)
      expect(settled).toBe(false)
      expect(processAbsent(running.launch.supervisorPid)).toBe(false)
      running.stop()
      const result = await running.exited
      expect(result.exitCode).not.toBe(0)
      expect(processAbsent(running.launch.supervisorPid)).toBe(true)
      op = await open(root)
      expect(await op.recordEnd(running.launch.id, result.exitCode)).toBe(result.exitCode)
      expect(op.launches()).toMatchObject([
        { id: running.launch.id, phase: 'ended', exitCode: result.exitCode },
      ])
    } finally {
      running?.stop()
      op.finish()
    }
  }, 30_000)

  test('corrupt stores refuse instead of opening an empty allocation domain', async () => {
    const root = project('a')
    mkdirSync(path.dirname(storePath), { recursive: true })
    writeFileSync(storePath, 'not sqlite')
    await expect(open(root)).rejects.toThrow('LEASE_STORE_UNAVAILABLE')
    expect(readFileSync(storePath, 'utf8')).toBe('not sqlite')
  })

  test('a retired root obtains a fresh project ID and an old writer cannot overwrite it', async () => {
    const root = project('a')
    const first = await open(root)
    first.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
    first.retire()
    first.finish()
    expect(ProjectOperation.inspect(root, storePath)).toBeNull()
    const second = await open(root)
    try {
      second.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      expect(second.projectId).not.toBe(first.projectId)
      expect(second.generation).toBe(1)
      expect(() => first.file('env').publish(generated('late callback'))).toThrow(
        'Operation has closed',
      )
    } finally {
      second.finish()
    }
  })

  test('a moved folder is a new project', async () => {
    const original = project('original')
    const first = await open(original)
    first.finish()

    const replacement = path.join(base, 'replacement')
    renameSync(original, replacement)
    expect(ProjectOperation.inspect(replacement, storePath)).toBeNull()
    const second = await open(replacement)
    try {
      expect(second.projectId).not.toBe(first.projectId)
      expect(second.root).toBe(fs.realpathSync(replacement))
    } finally {
      second.finish()
    }
  })

  test('prune removes missing idle roots and preserves reachable, allocated and locked projects', async () => {
    const missing = project('missing')
    const idle = await open(missing)
    idle.finish()
    const reachable = project('reachable')
    ;(await open(reachable)).finish()
    const allocated = project('allocated')
    const reserved = await open(allocated)
    reserved.allocate(
      allocation(allocated, 'allocated'),
      claims('allocated', 3000),
      targets(allocated),
    )
    reserved.finish()
    const locked = project('locked')
    const held = await open(locked)
    try {
      const roots = [missing, allocated, locked]
      for (const root of roots) renameSync(root, root + '-moved')
      expect(ProjectOperation.pruneIdle(storePath)).toEqual([
        { root: path.join(fs.realpathSync(base), 'missing'), projectId: idle.projectId },
      ])
      expect(ProjectOperation.pruneIdle(storePath)).toEqual([])
      expect(ProjectOperation.inspect(allocated + '-moved', storePath)).toBeNull()
      const moved = await open(allocated + '-moved')
      moved.finish()
      expect(moved.projectId).not.toBe(reserved.projectId)
      for (const root of roots) renameSync(root + '-moved', root)
      expect(ProjectOperation.inspect(missing, storePath)).toBeNull()
      expect(ProjectOperation.inspect(reachable, storePath)).not.toBeNull()
      expect(ProjectOperation.inspect(allocated, storePath)).toMatchObject({
        projectId: reserved.projectId,
        claims: expect.arrayContaining(claims('allocated', 3000)),
      })
      expect(ProjectOperation.inspect(locked, storePath)).toMatchObject({
        projectId: held.projectId,
        operation: { token: held.token },
      })
    } finally {
      held.finish()
    }
  })

  test("database busy refuses without resetting another project's reservations", async () => {
    const a = project('a')
    const b = project('b')
    const first = await open(a)
    first.allocate(allocation(a, 'a'), claims('a', 3000), targets(a))
    first.finish()
    const before = ProjectOperation.inspect(a, storePath)
    const connection = new Database(storePath)
    try {
      connection.exec('BEGIN IMMEDIATE')
      await expect(open(b)).rejects.toThrow('LEASE_STORE_UNAVAILABLE')
      connection.exec('ROLLBACK')
      expect(ProjectOperation.inspect(a, storePath)).toEqual(before)
    } finally {
      connection.close()
    }
  }, 10_000)

  test('parent/final symlinks and absolute or escaping output paths are refused', async () => {
    const root = project('a')
    const peer = project('peer')
    symlinkSync(peer, path.join(root, 'alias'))
    expect(() => prepareFileTarget(root, 'alias/out.env', 'env')).toThrow('PATH_CONFLICT')
    for (const output of [
      '../peer/out.env',
      '/tmp/out.env',
      'a/../out.env',
      '${HOME}/out.env',
      '.git/out',
      '.silo.lock',
      '.SILO.STARTUP',
    ]) {
      expect(() => prepareFileTarget(root, output, 'env')).toThrow()
    }
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      op.file('env').publish(generated('owned\n'))
      rmSync(op.file('env').path)
      writeFileSync(path.join(peer, 'canary'), 'peer\n')
      symlinkSync(path.join(peer, 'canary'), path.join(root, '.localnet.env'))
      expect(() => op.file('env').publish(generated('overwrite'))).toThrow('PATH_CONFLICT')
      expect(readFileSync(path.join(peer, 'canary'), 'utf8')).toBe('peer\n')
    } finally {
      op.finish()
    }
  })

  test('a config edit cannot redirect snapshot cleanup to its selected replacement path', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      op.file('env').publish(generated('owned\n'))
      writeFileSync(path.join(root, 'peer.env'), 'peer\n')
      writeFileSync(
        path.join(root, 'silo.toml'),
        'version=1\noutput="peer.env"\n[ports]\nAPP_PORT=3000\n',
      )
      op.file('env').remove()
      expect(existsSync(path.join(root, '.localnet.env'))).toBe(false)
      expect(readFileSync(path.join(root, 'peer.env'), 'utf8')).toBe('peer\n')
      op.retire()
    } finally {
      op.finish()
    }
  })

  test('mixed-role output aliases and an active config target cannot receive two file capabilities', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      const duplicate = prepareFileTarget(root, 'one.env', 'env')
      expect(() =>
        op.allocate(allocation(root, 'a'), claims('a', 3000), [
          ...targets(root).filter((t) => t.role !== 'env'),
          { role: 'env', target: duplicate },
          { role: 'kubeconfig', target: duplicate },
        ]),
      ).toThrow('PATH_CONFLICT')
      expect(() =>
        op.allocate(allocation(root, 'a'), claims('a', 3000), [
          ...targets(root).filter((t) => t.role !== 'env'),
          { role: 'env', target: prepareFileTarget(root, 'silo.toml', 'env') },
        ]),
      ).toThrow('PATH_CONFLICT')
      expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual([])
    } finally {
      op.finish()
    }
  })

  test('a generation cannot drop a published file role before owner cleanup', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), [
        ...targets(root),
        { role: 'kubeconfig', target: prepareFileTarget(root, 'kubeconfig', 'kubeconfig') },
      ])
      op.file('kubeconfig').publish(kubeconfig)
      const before = ProjectOperation.inspect(root, storePath)
      expect(() =>
        op.allocate(allocation(root, 'a', 3001), claims('a', 3001), targets(root)),
      ).toThrow('PATH_CONFLICT')
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before)
      expect(readFileSync(path.join(root, 'kubeconfig'), 'utf8')).toBe(kubeconfig)
      op.file('kubeconfig').remove()
      op.allocate(allocation(root, 'a', 3001), claims('a', 3001), targets(root))
      expect(
        ProjectOperation.inspect(root, storePath)
          ?.files.map((file) => file.role)
          .sort(),
      ).toEqual(['config', 'env', 'lock'])
      op.retire()
      expect(ProjectOperation.inspect(root, storePath)).toBeNull()
    } finally {
      op.finish()
    }
  })

  test('a generated file is cleaned before its path changes spelling', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      op.file('env').publish(generated('owned snapshot\n'))
      const before = ProjectOperation.inspect(root, storePath)
      expect(() =>
        op.allocate(allocation(root, 'a', 3001), claims('a', 3001), [
          ...targets(root).filter((t) => t.role !== 'env'),
          { role: 'env', target: prepareFileTarget(root, '.LOCALNET.ENV', 'env') },
        ]),
      ).toThrow('PATH_CONFLICT')
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before)
      expect(readFileSync(path.join(root, '.localnet.env'), 'utf8')).toBe(
        generated('owned snapshot\n'),
      )
    } finally {
      op.finish()
    }
  })

  test('real gated commands see the durable grant, and a failed checkpoint never executes a tool', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
      const observed = path.join(root, 'observed')
      const code =
        'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1],{readonly:true}); const row=db.query("SELECT receipt FROM launches").get(); await Bun.write(process.argv[2], row.receipt); db.close();'
      await runOwnedCommand(op, [process.execPath, '-e', code, storePath, observed], {
        kind: 'grant-observer',
        timeoutMs: 5000,
      })
      const { phase, groupId, leaderPid, supervisorPid } = JSON.parse(
        readFileSync(observed, 'utf8'),
      )
      expect({ phase, groupId }).toEqual({ phase: 'running', groupId: leaderPid })
      expect(groupId).not.toBe(supervisorPid)
      const db = new Database(storePath)
      db.exec(
        "CREATE TRIGGER fail_grant BEFORE UPDATE ON launches BEGIN SELECT RAISE(FAIL, 'fixture checkpoint failure'); END",
      )
      const canary = path.join(root, 'must-not-exist')
      try {
        await expect(
          startOwnedCommand(
            op,
            [process.execPath, '-e', 'await Bun.write(process.argv[1], "executed")', canary],
            { kind: 'refused-grant', timeoutMs: 5000 },
          ),
        ).rejects.toThrow('fixture checkpoint failure')
        expect(existsSync(canary)).toBe(false)
      } finally {
        db.exec('DROP TRIGGER fail_grant')
        db.close()
      }
    } finally {
      op.finish()
    }
  }, 15_000)
})

test('an env file claimed by another project is refused with an output folder as the way out', async () => {
  const outer = project('outer')
  const inner = project('outer/web')
  const holder = await open(inner)
  try {
    holder.allocate(allocation(inner, 'inner', 4300), claims('inner', 4300), targets(inner))
  } finally {
    holder.finish()
  }
  const held = ProjectOperation.inspect(inner, storePath)

  const withOutput = (output: string) => [
    { role: 'env' as const, target: prepareFileTarget(outer, output, 'env') },
    ...targets(outer).filter((t) => t.role !== 'env'),
  ]
  const requester = await open(outer)
  try {
    let refusal: unknown
    try {
      requester.allocate(
        allocation(outer, 'outer', 4301),
        claims('outer', 4301),
        withOutput('web/.localnet.env'),
      )
    } catch (error) {
      refusal = error
    }
    expect(refusal).toMatchObject({
      code: 'PATH_CONFLICT',
      details: { owner: fs.realpathSync(inner) },
    })
    const text = (refusal as Error).message
    expect(text).toContain(`belongs to ${fs.realpathSync(inner)}`)
    expect(text).toContain('set output to a file in another folder of this project')
    expect(text).toContain('Another instance name does not help')
    expect(text).not.toContain('choose another name')

    requester.allocate(
      allocation(outer, 'outer', 4301),
      claims('outer', 4301),
      withOutput('silo-out/.localnet.env'),
    )
    writeEnvAndLockfile(requester)
    expect(readFileSync(path.join(outer, 'silo-out/.localnet.env'), 'utf8')).toContain('4301')
  } finally {
    requester.finish()
  }
  expect(ProjectOperation.inspect(inner, storePath)).toEqual(held)
})

test('busy store maps SQLITE_BUSY to LEASE_STORE_UNAVAILABLE across prune, release and SlotQueue', async () => {
  const root = project('busy-map')
  const first = await open(root)
  try {
    first.allocate(allocation(root, 'busy-map', 4261), claims('busy-map', 4261), targets(root))
  } finally {
    first.finish()
  }
  const queue = new SlotQueue(storePath)
  expect(queue.runs()).toEqual([])

  const holder = new Database(storePath)
  try {
    holder.exec('BEGIN IMMEDIATE')
    expect(() => ProjectOperation.pruneIdle(storePath)).toThrow('LEASE_STORE_UNAVAILABLE')
    expect(() => ProjectOperation.openMissing(first.projectId, storePath)).toThrow(
      'LEASE_STORE_UNAVAILABLE',
    )
    expect(() => queue.runs()).toThrow('LEASE_STORE_UNAVAILABLE')
    holder.exec('ROLLBACK')
  } finally {
    holder.close()
  }
}, 25_000)

describe('generated files', () => {
  const withKubeconfig = (root: string) => [
    ...targets(root),
    {
      role: 'kubeconfig' as const,
      target: prepareFileTarget(root, 'out/kubeconfig', 'kubeconfig'),
    },
  ]

  test('missing and edited files are written again, with their folder', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), withKubeconfig(root))
      expect(writeEnvAndLockfile(op).changed).toBe(true)
      op.file('kubeconfig').publish(kubeconfig)
      const files = ['.localnet.env', '.silo.lock', 'out/kubeconfig'].map((file) =>
        path.join(root, file),
      )
      const before = files.map((file) => readFileSync(file, 'utf8'))
      expect(writeEnvAndLockfile(op).changed).toBe(false)

      writeFileSync(files[0]!, before[0]!.replaceAll('\n', '\r\n') + 'EDITED=1\r\n')
      rmSync(files[1]!)
      rmSync(path.join(root, 'out'), { recursive: true })
      expect(writeEnvAndLockfile(op).changed).toBe(true)
      op.file('kubeconfig').publish(kubeconfig)
      expect(files.map((file) => readFileSync(file, 'utf8'))).toEqual(before)

      for (const file of files) rmSync(file)
      expect(op.removeFiles()).toEqual([])
      op.retire()
    } finally {
      op.finish()
    }
  })

  test('a file somebody else put in place is neither overwritten nor deleted, and does not block cleanup', async () => {
    const root = project('a')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), withKubeconfig(root))
      writeEnvAndLockfile(op)
      const foreign = {
        '.localnet.env': 'SECRET=1\n',
        '.silo.lock': '{}\n',
        'out/kubeconfig': 'apiVersion: v1\nextensions:\n- name: other\n',
      }
      for (const [file, content] of Object.entries(foreign))
        writeFileSync(path.join(root, file), content)
      expect(() => op.file('env').publish(generated('new'))).toThrow('PATH_CONFLICT')
      expect(() => op.file('kubeconfig').publish(kubeconfig)).toThrow('PATH_CONFLICT')
      expect(
        op
          .removeFiles()
          .map((file) => path.relative(op.root, file))
          .sort(),
      ).toEqual(Object.keys(foreign).sort())
      for (const [file, content] of Object.entries(foreign))
        expect(readFileSync(path.join(root, file), 'utf8')).toBe(content)
      op.retire()
    } finally {
      op.finish()
    }
  })

  test("cleanup does not follow a symbolic link to another project's generated files", async () => {
    const root = project('a')
    const peer = project('peer')
    const op = await open(root)
    try {
      op.allocate(allocation(root, 'a'), claims('a', 3000), withKubeconfig(root))
      op.file('env').publish(generated('a'))
      op.file('kubeconfig').publish(kubeconfig)
      writeFileSync(path.join(peer, 'env'), generated('peer'))
      writeFileSync(path.join(peer, 'kubeconfig'), kubeconfig)
      rmSync(path.join(root, '.localnet.env'))
      symlinkSync(path.join(peer, 'env'), path.join(root, '.localnet.env'))
      rmSync(path.join(root, 'out'), { recursive: true })
      symlinkSync(peer, path.join(root, 'out'))
      op.removeFiles()
      expect(readFileSync(path.join(peer, 'env'), 'utf8')).toBe(generated('peer'))
      expect(readFileSync(path.join(peer, 'kubeconfig'), 'utf8')).toBe(kubeconfig)
    } finally {
      op.finish()
    }
  })

  test("a copied folder replaces the files it carries and leaves the original's alone", async () => {
    const root = project('a')
    const op = await open(root)
    op.allocate(allocation(root, 'a'), claims('a', 3000), withKubeconfig(root))
    writeEnvAndLockfile(op)
    op.file('kubeconfig').publish(kubeconfig)
    op.finish()
    const original = readFileSync(path.join(root, '.localnet.env'), 'utf8')
    const copy = path.join(base, 'copy')
    fs.cpSync(root, copy, { recursive: true })
    const second = await open(copy)
    try {
      expect(second.projectId).not.toBe(op.projectId)
      second.allocate(allocation(copy, 'copy', 3001), claims('copy', 3001), withKubeconfig(copy))
      writeEnvAndLockfile(second)
      expect(readFileSync(path.join(copy, '.localnet.env'), 'utf8')).toContain('APP_PORT=3001')
      expect(readFileSync(path.join(root, '.localnet.env'), 'utf8')).toBe(original)
    } finally {
      second.finish()
    }
  })
})

test("CI exports append to the runner's file", async () => {
  const root = project('a')
  const op = await open(root)
  const file = path.join(base, 'github.env')
  try {
    op.allocate(allocation(root, 'a'), claims('a', 3000), targets(root))
    writeFileSync(file, 'BEFORE=1\n')
    appendGithubEnv(op, file)
    const exported = readFileSync(file, 'utf8')
    expect(exported).toStartWith('BEFORE=1\n')
    for (const line of [
      'APP_PORT=3000',
      'COMPOSE_PROJECT_NAME=localnet-a',
      `SILO_PROJECT_ID=${op.projectId}`,
      'SILO_GENERATION=1',
    ])
      expect(exported).toContain(`${line}\n`)
  } finally {
    op.finish()
  }
})

test('a project stored by silo 1.4 keeps its identity, whatever its disk and folder numbers were', async () => {
  const root = project('a')
  const op = await open(root)
  op.allocate(allocation(root, 'a'), claims('a', 3000), [
    ...targets(root),
    { role: 'kubeconfig', target: prepareFileTarget(root, 'kubeconfig', 'kubeconfig') },
  ])
  writeEnvAndLockfile(op)
  op.finish()
  const temporary = path.join(root, `.silo-${op.projectId}-interrupted.tmp`)
  writeFileSync(temporary, 'interrupted')
  writeFileSync(path.join(root, 'kubeconfig'), 'unmarked')
  storeAsRelease14(storePath)
  const db = new Database(storePath)
  try {
    db.query(
      "UPDATE files SET receipt = json_set(receipt, '$.pending', json(?)) WHERE role = 'env'",
    ).run(
      JSON.stringify({
        action: 'publish',
        temporary,
        identity: '99/9',
        hash: digest('interrupted'),
      }),
    )
    db.query(
      "INSERT INTO sinks (project_id, generation, target_key, receipt) VALUES (?, 1, 'sink', '{}')",
    ).run(op.projectId)
  } finally {
    db.close()
  }

  expect(ProjectOperation.inspect(root, storePath)).toMatchObject({
    projectId: op.projectId,
    generation: 1,
  })
  const adopted = await open(root)
  try {
    expect(adopted.projectId).toBe(op.projectId)
    expect(existsSync(temporary)).toBe(false)
    expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual(
      expect.arrayContaining(claims('a', 3000)),
    )
    expect(ProjectOperation.inspect(root, storePath)?.claims).toHaveLength(2)
    adopted.file('kubeconfig').publish(kubeconfig)
    expect(readFileSync(path.join(root, 'kubeconfig'), 'utf8')).toBe(kubeconfig)
    expect(adopted.removeFiles()).toEqual([])
    adopted.retire()
  } finally {
    adopted.finish()
  }
})
