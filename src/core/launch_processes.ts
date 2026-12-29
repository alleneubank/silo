import { readFileSync } from "node:fs";
import type { RunningLaunch } from "./lease_types";
import { probeProcess } from "./process_identity";

const PROBE_TIMEOUT_MS = 5000;

const readBootId = (): string => {
  if (process.platform === "linux") return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const result = Bun.spawnSync(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: PROBE_TIMEOUT_MS });
  const value = result.stdout.toString().trim();
  if (result.exitCode !== 0 || value === "") throw new Error("Cannot read this computer's boot ID");
  return value;
};

let currentBootId: string | undefined;
/** Changes with each restart, so a process number recorded before one names nothing of ours. */
export const bootId = (): string => currentBootId ??= readBootId();

type ProcessView = "ours" | "other" | "absent" | "unknown";

/** Silo's supervisor and executor carry the launch ID, a random UUID, in their command line. */
const viewProcesses = (pids: number[], launchId: string): Map<number, ProcessView> => {
  const result = Bun.spawnSync(["ps", "-ww", "-o", "pid=,stat=,command=", "-p", pids.join(",")], {
    stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: PROBE_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" },
  });
  const views = new Map<number, ProcessView>();
  for (const line of result.stdout.toString().split("\n")) {
    const [, pid, stat, command] = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line) ?? [];
    if (pid === undefined || stat === undefined || command === undefined) continue;
    // A process that exited but was not reaped has lost its command line.
    views.set(Number(pid), stat.startsWith("Z") ? "absent" : command.includes(launchId) ? "ours" : "other");
  }
  for (const pid of pids) if (!views.has(pid)) views.set(pid, probeProcess(pid) === "absent" ? "absent" : "unknown");
  return views;
};

type LaunchProcesses = {
  supervisor: "ours" | "gone" | "unknown";
  /** The executor's process group: the command and everything it started. */
  group: "ours" | "gone" | "unknown";
};

/** A number that now names another program's process or group is never ours. */
export const observeProcesses = (launch: RunningLaunch): LaunchProcesses => {
  const views = viewProcesses([launch.supervisorPid, launch.leaderPid], launch.id);
  const settled = (view: ProcessView): "ours" | "gone" | "unknown" => view === "other" || view === "absent" ? "gone" : view;
  const supervisor = settled(views.get(launch.supervisorPid)!);
  const leader = views.get(launch.leaderPid)!;
  // The kernel gives no new process the number of a group that still has members.
  if (leader !== "absent") return { supervisor, group: settled(leader) };
  if (probeProcess(-launch.groupId) === "absent") return { supervisor, group: "gone" };
  if (launch.bootId === null) return { supervisor, group: "unknown" };
  return { supervisor, group: launch.bootId === bootId() ? "ours" : "gone" };
};
