import { describe, expect, test } from 'bun:test'
import { replacementRefusal } from './allocation'

describe('replacing the current generation', () => {
  test('a different name while the generation runs names it without blaming --force', () => {
    const refusal = replacementRefusal({ name: 'guest3', phase: 'running' }, false)
    expect(refusal?.code).toBe('ALREADY_RUNNING')
    expect(refusal?.message).toContain('"guest3" is running')
    expect(refusal?.message).toContain('Run silo down first')
    expect(refusal?.message).not.toContain('--force')
  })

  test('a retained or uncertain generation is described as such', () => {
    expect(replacementRefusal({ name: 'guest3', phase: 'retained' }, false)?.message).toContain(
      '"guest3" still holds resources from its last run',
    )
    expect(
      replacementRefusal({ name: 'guest3', phase: 'cleanup-required' }, false)?.message,
    ).toContain('"guest3" needs cleanup')
  })

  test('--force against an occupied generation explains what comes first', () => {
    const refusal = replacementRefusal({ name: 'guest3', phase: 'running' }, true)
    expect(refusal?.code).toBe('ALREADY_RUNNING')
    expect(refusal?.message).toBe(
      'ALREADY_RUNNING: --force works only after silo down has removed everything, with --delete-cluster if there is a cluster. Parallel stacks need separate folders and names.',
    )
  })

  test('a generation that owns nothing may be replaced', () => {
    for (const phase of ['reserved', 'stopped'] as const) {
      expect(replacementRefusal({ name: 'guest3', phase }, false)).toBeNull()
      expect(replacementRefusal({ name: 'guest3', phase }, true)).toBeNull()
    }
  })
})
