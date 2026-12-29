import { z } from "zod";
import { AllocationSchema, FileReceiptSchema, LaunchSchema, type Allocation, type FileReceipt, type Launch, type Lifecycle } from "./lease_types";

/** What silo 1.4 stored, read as today's facts. Nothing here writes. */

const LaunchRowSchema = z.object({
  id: z.string(), kind: z.string(), command: z.array(z.string()),
  phase: z.enum(["planned", "cancelled", "granted", "exited", "resolved"]),
  terminal: z.boolean(), reconciled: z.boolean(),
  supervisorPid: z.number().nullable(), leaderPid: z.number().nullable(), groupId: z.number().nullable(), exitCode: z.number().nullable(),
});

export const launchOfRelease14 = (stored: unknown): Launch => {
  const { id, kind, command, phase, terminal, exitCode, ...processes } = LaunchRowSchema.parse(stored);
  if (phase === "planned") return { id, kind, command, phase };
  // An exit was recorded there before the processes were seen to be gone.
  if (!terminal && (phase === "granted" || phase === "exited")) {
    const { supervisorPid, leaderPid, groupId } = processes;
    return LaunchSchema.parse({ id, kind, command, phase: "running", supervisorPid, leaderPid, groupId, bootId: null });
  }
  return { id, kind, command, phase: "ended", exitCode };
};

const lifecycleOfRelease14 = (at: string, phase: string, launches: unknown[], liveResources: boolean): Lifecycle => {
  const pending = liveResources || launches.some(launch => !LaunchRowSchema.parse(launch).reconciled);
  const none = { start: null, cleanup: null };
  switch (phase) {
    case "running": case "retained": return { start: { at, ended: true }, cleanup: null };
    // Until Tilt ran, a start left the word it had found.
    case "reserved": return launches.length > 0 ? { start: { at, ended: false }, cleanup: null } : none;
    case "stopped": return pending ? { start: { at, ended: false }, cleanup: null } : { start: null, cleanup: { at, ended: true, k3d: true } };
    default: return { start: { at, ended: false }, cleanup: null };
  }
};

export const allocationOfRelease14 = (snapshot: unknown, history: { phase: string; launches: unknown[]; liveResources: boolean }): Allocation => {
  const allocation = AllocationSchema.omit({ lifecycle: true }).parse(snapshot);
  const at = allocation.state.tiltStartedAt ?? allocation.state.createdAt;
  return { ...allocation, lifecycle: lifecycleOfRelease14(at, history.phase, history.launches, history.liveResources) };
};

const FileRowSchema = FileReceiptSchema.extend({
  published: z.object({ hash: z.string() }).nullable(),
  pending: z.object({ hash: z.string().optional(), temporary: z.string().optional() }).nullable(),
});

/** `temporary` is a half-written file that nothing else would remove. */
export const fileOfRelease14 = (stored: unknown): { receipt: FileReceipt; temporary: string | undefined } => {
  const { role, target, published, pending } = FileRowSchema.parse(stored);
  const unmarkedHashes = role === "kubeconfig" ? [published?.hash, pending?.hash].filter(hash => hash !== undefined) : [];
  return { receipt: { role, target, unmarkedHashes }, temporary: pending?.temporary };
};
