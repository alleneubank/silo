import { expect, test } from 'bun:test'
import { observedLaunch } from './status'
import type { ExecutorCompletion, Launch, RunningLaunch } from '../core/lease_types'
import { processAbsent } from '../core/lease_store'

const running = (pid: number): RunningLaunch => ({
  id: 'status-launch',
  kind: 'tilt-ci',
  command: ['tilt', 'ci'],
  phase: 'running',
  supervisorPid: pid,
  leaderPid: pid,
  groupId: pid,
  bootId: 'test',
})

test('an absent recorded group without a completion has an unknown result', async () => {
  const child = Bun.spawn(['/usr/bin/true'], { detached: true, stdout: 'ignore', stderr: 'ignore' })
  await child.exited
  expect(processAbsent(child.pid)).toBe(true)
  expect(observedLaunch(running(child.pid), null)).toEqual({
    launchId: 'status-launch',
    state: 'terminated',
    groupsAbsent: true,
    completion: null,
  })
})

test('a live or recycled recorded PID does not prove group absence', () => {
  expect(observedLaunch(running(process.pid), null)).toEqual({
    launchId: 'status-launch',
    state: 'live-or-unknown',
    groupsAbsent: false,
    completion: null,
  })
})

test('an ended command is completed with an exit code and terminated without one', () => {
  const ended = (exitCode: number | null): Launch => ({
    id: 'status-launch',
    kind: 'tilt-ci',
    command: [],
    phase: 'ended',
    exitCode,
  })
  expect(observedLaunch(ended(143), null)).toMatchObject({ state: 'completed', groupsAbsent: true })
  expect(observedLaunch(ended(null), null)).toMatchObject({
    state: 'terminated',
    groupsAbsent: true,
  })
})

test('a durable completion can precede process-group disappearance', () => {
  const completion: ExecutorCompletion = {
    projectId: 'project',
    generation: 1,
    launchId: 'status-launch',
    leaderPid: process.pid,
    groupId: process.pid,
    started: true,
    exitCode: 143,
    completedAt: '2026-11-09T00:00:00Z',
  }
  expect(observedLaunch(running(process.pid), completion)).toEqual({
    launchId: 'status-launch',
    state: 'completed',
    groupsAbsent: false,
    completion,
  })
})

test('an ungranted plan has no observable process identity', () => {
  expect(
    observedLaunch({ id: 'status-launch', kind: 'tilt-ci', command: [], phase: 'planned' }, null),
  ).toEqual({
    launchId: 'status-launch',
    state: 'unconfirmed',
    groupsAbsent: false,
    completion: null,
  })
})
