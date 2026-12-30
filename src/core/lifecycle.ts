import type { Lifecycle, LifecyclePhase } from "./lease_types";

/** What is known about one started command: its processes live, nobody can tell, or they are gone. */
export type LaunchState = "live" | "unknown" | "unrecorded-end" | "ended";

/** The one place that works out a project's state. It asks neither Docker nor the store. */
export const lifecyclePhase = ({ lifecycle: { start, cleanup }, launches, operationAbandoned }: {
  lifecycle: Lifecycle; launches: readonly LaunchState[]; operationAbandoned: boolean;
}): LifecyclePhase => {
  if (launches.includes("live")) return "running";
  if (launches.some(state => state !== "ended") || operationAbandoned) return "cleanup-required";
  if (cleanup?.ended === false || start?.ended === false) return "cleanup-required";
  if (start) return "retained";
  return cleanup ? "stopped" : "reserved";
};
