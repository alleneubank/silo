import { expect, test } from "bun:test";
import { lifecyclePhase, type LaunchState } from "./lifecycle";
import type { Lifecycle, LifecyclePhase } from "./lease_types";

const start = (ended: boolean) => ({ at: "start", ended });
const cleanup = (ended: boolean, k3d = true) => ({ at: "cleanup", ended, k3d });

const cases: [string, Lifecycle, LaunchState[], boolean, LifecyclePhase][] = [
  ["nothing was started", { start: null, cleanup: null }, [], false, "reserved"],
  ["a crash while nothing was started", { start: null, cleanup: null }, [], true, "cleanup-required"],
  ["a process lives, also in an unfinished start", { start: start(false), cleanup: null }, ["ended", "live"], false, "running"],
  ["a start did not end", { start: start(false), cleanup: null }, ["ended"], false, "cleanup-required"],
  ["nobody recorded how a command ended", { start: start(true), cleanup: null }, ["unrecorded-end"], false, "cleanup-required"],
  ["nobody can tell whether a command lives", { start: start(true), cleanup: null }, ["unknown"], false, "cleanup-required"],
  ["everything ended", { start: start(true), cleanup: null }, ["ended"], false, "retained"],
  ["the cleanup kept the cluster", { start: start(true), cleanup: cleanup(true, false) }, ["ended"], false, "retained"],
  ["a cleanup did not end", { start: start(true), cleanup: cleanup(false) }, ["ended"], false, "cleanup-required"],
  ["a full cleanup came last", { start: null, cleanup: cleanup(true) }, ["ended"], false, "stopped"],
];
test.each(cases)("%s", (_, lifecycle, launches, operationAbandoned, phase) => {
  expect(lifecyclePhase({ lifecycle, launches, operationAbandoned })).toBe(phase);
});
