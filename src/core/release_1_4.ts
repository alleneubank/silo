import os from 'node:os'
import { z } from 'zod'
import { SiloError } from '../utils/errors'
import { bootId } from './launch_processes'
import {
  AllocationSchema,
  FileReceiptSchema,
  LaunchSchema,
  type Allocation,
  type FileReceipt,
  type Launch,
  type Lifecycle,
} from './lease_types'

/** What silo 1.4 stored, read as today's facts. Nothing here writes. */

const LaunchRowSchema = z.object({
  id: z.string(),
  kind: z.string(),
  command: z.array(z.string()),
  phase: z.enum(['planned', 'cancelled', 'granted', 'exited', 'resolved']),
  terminal: z.boolean(),
  reconciled: z.boolean(),
  supervisorIdentity: z.string().nullable(),
  supervisorPid: z.number().nullable(),
  leaderPid: z.number().nullable(),
  groupId: z.number().nullable(),
  exitCode: z.number().nullable(),
})

/** Release 1.4 recorded no boot, but the supervisor's start: "<uid> <group> Tue Dec 29 22:52:05 2026 <command>", in UTC. */
const bootOfRelease14 = (supervisorIdentity: string | null): string => {
  const [, day, time, year] =
    /^\s*\d+\s+\d+\s+\w{3}\s+(\w{3}\s+\d+)\s+([\d:]{8})\s+(\d{4})\s/.exec(
      supervisorIdentity ?? '',
    ) ?? []
  const startedAt = Date.parse(`${day} ${year} ${time} UTC`)
  if (Number.isNaN(startedAt))
    throw new SiloError(
      'Silo 1.4 recorded a command without the start of its supervisor',
      'LEASE_STORE_UNAVAILABLE',
    )
  return startedAt >= Date.now() - os.uptime() * 1000 ? bootId() : 'an earlier boot'
}

export const launchOfRelease14 = (stored: unknown): Launch => {
  const { id, kind, command, phase, terminal, exitCode, supervisorIdentity, ...processes } =
    LaunchRowSchema.parse(stored)
  if (phase === 'planned') return { id, kind, command, phase }
  // An exit was recorded there before the processes were seen to be gone.
  if (!terminal && (phase === 'granted' || phase === 'exited')) {
    const { supervisorPid, leaderPid, groupId } = processes
    return LaunchSchema.parse({
      id,
      kind,
      command,
      phase: 'running',
      supervisorPid,
      leaderPid,
      groupId,
      bootId: bootOfRelease14(supervisorIdentity),
    })
  }
  return { id, kind, command, phase: 'ended', exitCode }
}

const lifecycleOfRelease14 = (
  at: string,
  phase: string,
  launches: unknown[],
  liveResources: boolean,
  abandoned: boolean,
): Lifecycle => {
  const pending =
    liveResources || launches.some((launch) => !LaunchRowSchema.parse(launch).reconciled)
  const none = { start: null, cleanup: null }
  // It could call for cleanup because of somebody else's objects. Without a command, this project made none.
  if (launches.length === 0 && !liveResources) return none
  // Its word does not show which command died, so that may have been a start or a cleanup.
  if (abandoned) return { start: { at, ended: false }, cleanup: null }
  switch (phase) {
    case 'running':
    case 'retained':
      return { start: { at, ended: true }, cleanup: null }
    // Until Tilt ran, a start left the word it had found.
    case 'reserved':
      return { start: { at, ended: false }, cleanup: null }
    case 'stopped':
      return pending
        ? { start: { at, ended: false }, cleanup: null }
        : { start: null, cleanup: { at, ended: true, k3d: true } }
    default:
      return { start: { at, ended: false }, cleanup: null }
  }
}

export const allocationOfRelease14 = (
  snapshot: unknown,
  history: { phase: string; launches: unknown[]; liveResources: boolean; abandoned: boolean },
): Allocation => {
  const allocation = AllocationSchema.omit({ lifecycle: true }).parse(snapshot)
  const at = allocation.state.tiltStartedAt ?? allocation.state.createdAt
  return {
    ...allocation,
    lifecycle: lifecycleOfRelease14(
      at,
      history.phase,
      history.launches,
      history.liveResources,
      history.abandoned,
    ),
  }
}

const FileRowSchema = FileReceiptSchema.extend({
  published: z.object({ hash: z.string() }).nullable(),
  pending: z.object({ hash: z.string().optional(), temporary: z.string().optional() }).nullable(),
})

/** `temporary` is a half-written file that nothing else would remove. */
export const fileOfRelease14 = (
  stored: unknown,
): { receipt: FileReceipt; temporary: string | undefined } => {
  const { role, target, published, pending } = FileRowSchema.parse(stored)
  const unmarkedHashes =
    role === 'kubeconfig'
      ? [published?.hash, pending?.hash].filter((hash) => hash !== undefined)
      : []
  return { receipt: { role, target, unmarkedHashes }, temporary: pending?.temporary }
}
