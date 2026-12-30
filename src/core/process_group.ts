import { probeProcess } from './process_identity'
import { logger } from '../utils/logger'

/** After SIGKILL a group leaves within the kernel's reaping, not its own handlers. */
export const KILL_SETTLE_MS = 5000
const POLL_MS_MIN = 20
const POLL_MS_MAX = 250

/** Waits for the condition, not the time; false once the time is over. */
export const waitUntil = async (condition: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  let delay = POLL_MS_MIN
  while (!condition()) {
    if (Date.now() >= deadline) return condition()
    await Bun.sleep(Math.min(delay, Math.max(1, deadline - Date.now())))
    delay = Math.min(delay * 2, POLL_MS_MAX)
  }
  return true
}

export const signalUnlessGone = (pidOrGroup: number, signal: 'SIGTERM' | 'SIGKILL'): void => {
  try {
    process.kill(pidOrGroup, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

/**
 * Stops a process group whose supervisor is gone: SIGTERM, then SIGKILL. Asks
 * before each signal whether the group is still the recorded one, and sends
 * nothing when it is not or nobody can tell.
 */
export const stopGroup = async ({
  groupId,
  graceMs,
  owned,
}: {
  groupId: number
  graceMs: number
  owned: () => Promise<'ours' | 'gone' | 'unknown'>
}): Promise<'group-gone' | 'not-ours' | 'unknown' | 'survived-kill'> => {
  const groupAbsent = () => probeProcess(-groupId) === 'absent'
  for (const [signal, settleMs] of [
    ['SIGTERM', graceMs],
    ['SIGKILL', KILL_SETTLE_MS],
  ] as const) {
    if (groupAbsent()) return 'group-gone'
    const state = await owned()
    if (state !== 'ours') return state === 'gone' ? 'not-ours' : 'unknown'
    logger.warn(`sending ${signal} to process group ${groupId} directly: its supervisor is gone`)
    signalUnlessGone(-groupId, signal)
    await waitUntil(groupAbsent, settleMs)
  }
  return groupAbsent() ? 'group-gone' : 'survived-kill'
}
