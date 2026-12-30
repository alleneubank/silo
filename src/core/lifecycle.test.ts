import { expect, test } from 'bun:test'
import { lifecyclePhase, type LaunchState } from './lifecycle'
import type { Lifecycle, LifecyclePhase } from './lease_types'

const start = (ended: boolean) => ({ at: 'start', ended })
const cleanup = (ended: boolean, k3d = true) => ({ at: 'cleanup', ended, k3d })

const cases: [string, Lifecycle, LaunchState[], LifecyclePhase][] = [
  ['nothing was started', { start: null, cleanup: null }, [], 'reserved'],
  [
    'a process lives, also in an unfinished start',
    { start: start(false), cleanup: null },
    ['ended', 'live'],
    'running',
  ],
  ['a start did not end', { start: start(false), cleanup: null }, ['ended'], 'cleanup-required'],
  [
    'nobody recorded how a command ended',
    { start: start(true), cleanup: null },
    ['unrecorded-end'],
    'cleanup-required',
  ],
  [
    'nobody can tell whether a command lives',
    { start: start(true), cleanup: null },
    ['unknown'],
    'cleanup-required',
  ],
  ['everything ended', { start: start(true), cleanup: null }, ['ended'], 'retained'],
  [
    'the cleanup kept the cluster',
    { start: start(true), cleanup: cleanup(true, false) },
    ['ended'],
    'retained',
  ],
  [
    'a cleanup did not end',
    { start: start(true), cleanup: cleanup(false) },
    ['ended'],
    'cleanup-required',
  ],
  ['a full cleanup came last', { start: null, cleanup: cleanup(true) }, ['ended'], 'stopped'],
]
test.each(cases)('%s', (_, lifecycle, launches, phase) => {
  expect(lifecyclePhase({ lifecycle, launches })).toBe(phase)
})
