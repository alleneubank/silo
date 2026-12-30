import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { bootId, observeProcesses } from './launch_processes'
import { stopLaunch } from './owned_command'
import { processAbsent } from './lease_store'
import type { RunningLaunch } from './lease_types'
import { launchOfRelease14 } from './release_1_4'

const groups: number[] = []
afterEach(() => {
  for (const group of groups.splice(0)) if (!processAbsent(-group)) process.kill(-group, 'SIGKILL')
})

const id = randomUUID()
/** A process group whose leader has, or has not, the launch's ID in its command line. */
const group = async (marked: boolean, script = 'sleep 60 & wait'): Promise<Bun.Subprocess> => {
  const proc = Bun.spawn(['/bin/sh', '-c', script, marked ? id : 'somebody-else'], {
    detached: true,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  })
  groups.push(proc.pid)
  await Bun.sleep(200)
  return proc
}
const launch = (supervisorPid: number, groupId: number, boot = bootId()): RunningLaunch => ({
  id,
  kind: 'tilt-up',
  command: ['tilt', 'up'],
  phase: 'running',
  supervisorPid,
  leaderPid: groupId,
  groupId,
  bootId: boot,
})
const absentPid = async (): Promise<number> => {
  const proc = Bun.spawn(['/usr/bin/true'])
  await proc.exited
  return proc.pid
}

test('a group whose supervisor died is stopped', async () => {
  const { pid, exited } = await group(true)
  const recorded = launch(await absentPid(), pid)
  expect(observeProcesses(recorded)).toEqual({ supervisor: 'gone', group: 'ours' })
  expect(await stopLaunch(recorded)).toBe(true)
  await exited
  expect(processAbsent(-pid)).toBe(true)
})

test('process numbers that name other programs now have ended and get no signal', async () => {
  const { pid } = await group(false)
  const recorded = launch(process.pid, pid)
  expect(observeProcesses(recorded)).toEqual({ supervisor: 'gone', group: 'gone' })
  expect(await stopLaunch(recorded)).toBe(false)
  expect(processAbsent(-pid)).toBe(false)
})

test('a group that outlived its leader is ours only since the same boot', async () => {
  const leader = await group(true, 'sleep 60 & exit 0')
  await leader.exited
  const supervisor = await absentPid()
  expect(observeProcesses(launch(supervisor, leader.pid)).group).toBe('ours')
  expect(observeProcesses(launch(supervisor, leader.pid, 'an earlier boot')).group).toBe('gone')
  expect(await stopLaunch(launch(supervisor, leader.pid, 'an earlier boot'))).toBe(false)
  expect(processAbsent(-leader.pid)).toBe(false)
  expect(await stopLaunch(launch(supervisor, leader.pid))).toBe(true)
  expect(processAbsent(-leader.pid)).toBe(true)
}, 20_000)

test('a command of silo 1.4 is of this boot when its supervisor started after it', () => {
  const stored = (year: number) =>
    launchOfRelease14({
      id,
      kind: 'tilt-up',
      command: ['tilt', 'up'],
      phase: 'granted',
      terminal: false,
      reconciled: false,
      supervisorPid: 4001,
      leaderPid: 4002,
      groupId: 4002,
      exitCode: null,
      supervisorIdentity: `  501  4001 Tue Dec  9 22:52:05 ${year}     /account/janitor --pgroup-only`,
    })
  expect(stored(new Date().getUTCFullYear() + 1)).toMatchObject({
    phase: 'running',
    bootId: bootId(),
  })
  expect(stored(2020)).toMatchObject({ phase: 'running', bootId: 'an earlier boot' })
})
