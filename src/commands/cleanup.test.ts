import { afterAll, beforeAll, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { privateAccount } from "../core/fixtures/private_account";
import { storeAsRelease14 } from "../core/fixtures/release_1_4";
import { ProjectOperation, processAbsent } from "../core/lease_store";
import { installStandIns } from "./fixtures/stand_ins";
import { addObject, objects } from "./fixtures/docker";

let base: string;
beforeAll(async () => {
  base = mkdtempSync(path.join(os.tmpdir(), "silo-cleanup-"));
  installStandIns(path.join(base, "bin"));
});
afterAll(() => { if (base) rmSync(base, { recursive: true }); });

/** An account and an engine of its own for each test, so that prune sees no other test's projects. */
const world = async (label: string) => {
  const home = path.join(base, label);
  const account = path.join(home, "account");
  mkdirSync(account, { recursive: true });
  const build = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../cli.ts")], target: "bun", outdir: path.join(home, "silo"), plugins: [privateAccount(account)] });
  if (!build.success) throw new AggregateError(build.logs, "Private CLI build failed");
  const engine = path.join(home, "engine");
  const storePath = path.join(account, ".silo/leases.sqlite");
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${path.join(base, "bin")}:${process.env.PATH}`, HOME: account, SILO_FAKE_DOCKER: engine, DOCKER_HOST: "unix:///private-fixture.sock", CI: "false", GITHUB_ACTIONS: "false" };
  const command = [process.execPath, path.join(home, "silo/cli.js")];
  const project = (name: string, { k3d = false, extra = "" } = {}) => {
    const root = path.join(home, name);
    mkdirSync(root);
    writeFileSync(path.join(root, "silo.toml"), `version = 1\n${extra}${k3d ? "[k3d]\nenabled = true\n" : ""}[ports]\nTILT_PORT = "random"\n`);
    writeFileSync(path.join(root, "quick-ci"), "");
    writeFileSync(path.join(root, "planned-container"), JSON.stringify({ name: `localnet-${name}-web-1`, compose: `localnet-${name}` }));
    return root;
  };
  const silo = async (root: string, ...args: string[]) => {
    const proc = Bun.spawn([...command, ...args, "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 40_000 });
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { exitCode, result: JSON.parse(stdout), stderr };
  };
  const ok = async (root: string, ...args: string[]) => {
    const outcome = await silo(root, ...args);
    expect(outcome.exitCode, JSON.stringify(outcome)).toBe(0);
    return outcome.result;
  };
  /** Starts silo in the background and waits until a stand-in reports that it is busy. */
  const busy = async (root: string, ...args: string[]) => {
    const proc = Bun.spawn([...command, ...args], { cwd: root, env, detached: true, stdout: "ignore", stderr: "pipe" });
    const deadline = Date.now() + 20_000;
    while (!existsSync(path.join(root, "ready"))) {
      if (proc.exitCode !== null || Date.now() > deadline) throw new Error(`silo ended early: ${await new Response(proc.stderr).text()}`);
      await Bun.sleep(20);
    }
    return proc;
  };
  const names = () => objects(engine).map(({ kind, name }) => `${kind}/${name}`).sort();
  return { home, engine, storePath, env, project, silo, ok, busy, names };
};

const FOREIGN = ["container/k3d-localnet-dev2-server-0", "container/localnet-dev2-web-1", "network/localnet-dev2_default", "volume/localnet-dev_data", "volume/peer"];
const addForeign = (engine: string) => {
  const compose = { labels: { "com.docker.compose.project": "localnet-dev2" } };
  addObject(engine, "container", "localnet-dev2-web-1", compose);
  addObject(engine, "network", "localnet-dev2_default", compose);
  addObject(engine, "container", "k3d-localnet-dev2-server-0", { labels: { "k3d.cluster": "localnet-dev2" } });
  addObject(engine, "volume", "localnet-dev_data", { labels: { "com.docker.compose.project": "localnet-dev" } });
  addObject(engine, "volume", "peer");
};

test("a cluster survives down, --clean names the option that removes it, and only our objects ever go", async () => {
  const { project, ok, silo, names, engine } = await world("keeps");
  const root = project("dev", { k3d: true });
  expect((await ok(root, "ci", "dev")).project.phase).toBe("retained");
  addForeign(engine);
  expect((await ok(root, "down")).project).toMatchObject({ phase: "retained", problem: null, resources: [], sinks: [] });
  expect(names()).toContain("container/k3d-localnet-dev-server-0");
  expect(names()).not.toContain("container/localnet-dev-web-1");

  const refused = await silo(root, "down", "--clean");
  expect(refused).toMatchObject({ exitCode: 1, result: { code: "CLEANUP_REQUIRED" } });
  expect(refused.result.message).toContain("silo down --delete-cluster --clean");
  expect(existsSync(path.join(root, ".localnet.env"))).toBe(true);

  await ok(root, "ci");
  expect(readFileSync(path.join(engine, "requests.log"), "utf8").match(/network create/g)).toHaveLength(1);
  expect((await ok(root, "down", "--delete-cluster", "--clean")).project).toBeNull();
  expect(names()).toEqual(FOREIGN);
  expect(existsSync(path.join(root, ".localnet.env"))).toBe(false);
}, 60_000);

test("a copied folder does not get the original's cluster credentials, and a repeated up restores its own", async () => {
  const { home, project, ok, busy } = await world("kubeconfig");
  const root = project("dev", { k3d: true });
  writeFileSync(path.join(root, "silo.toml"), readFileSync(path.join(root, "silo.toml"), "utf8").replace("enabled = true\n", 'enabled = true\nkubeconfigPath = "kubeconfig"\n'));
  unlinkSync(path.join(root, "quick-ci"));
  const proc = await busy(root, "up", "dev");
  const deadline = Date.now() + 15_000;
  while ((await ok(root, "status")).project.operation) assert(Date.now() < deadline);
  const kubeconfig = path.join(root, "kubeconfig"), original = readFileSync(kubeconfig, "utf8");

  const copy = path.join(home, "copy");
  cpSync(root, copy, { recursive: true });
  await ok(copy, "env", "copy");
  expect(existsSync(path.join(copy, "kubeconfig"))).toBe(false);
  expect(readFileSync(kubeconfig, "utf8")).toBe(original);

  unlinkSync(kubeconfig);
  expect((await ok(root, "up")).changed).toBe(false);
  expect(readFileSync(kubeconfig, "utf8")).toBe(original);
  await ok(root, "down", "--delete-cluster", "--clean");
  await proc.exited;
}, 60_000);

test("a project whose named volume stayed starts again after down and after down --clean", async () => {
  const { project, ok, names, engine } = await world("volumes");
  const root = project("dev");
  await ok(root, "ci", "dev");
  addObject(engine, "volume", "localnet-dev_data", { labels: { "com.docker.compose.project": "localnet-dev" } });
  expect((await ok(root, "down")).project.phase).toBe("stopped");
  expect(names()).toEqual(["volume/localnet-dev_data"]);
  expect((await ok(root, "ci")).project.phase).toBe("retained");
  await ok(root, "down", "--clean");
  expect((await ok(root, "ci", "dev")).project.phase).toBe("retained");
  await ok(root, "down", "--clean");
  expect(names()).toEqual(["volume/localnet-dev_data"]);
}, 60_000);

test("a volume under the project's name that Compose did not make is refused", async () => {
  const { project, silo, names, engine } = await world("foreign-volume");
  const root = project("dev");
  addObject(engine, "volume", "localnet-dev_data");
  expect((await silo(root, "ci", "dev")).result.code).toBe("NAME_CONFLICT");
  expect(names()).toEqual(["volume/localnet-dev_data"]);
}, 60_000);

for (const [stage, killed] of [["network create", "silo"], ["volume create", "both"], ["k3d", "both"], ["tilt", "silo"], ["tilt", "both"]] as const) {
  test(`kill -9 of ${killed === "both" ? "silo and its supervisor" : "silo"} during ${stage}: down removes everything`, async () => {
    const { project, ok, busy, names, storePath, engine } = await world(`kill-${stage.replace(" ", "-")}-${killed}`);
    const root = project("dev", { k3d: true });
    if (stage === "k3d") writeFileSync(path.join(root, "block-k3d"), "");
    else if (stage === "tilt") unlinkSync(path.join(root, "quick-ci"));
    else writeFileSync(path.join(root, "block-docker"), stage);
    // k3d's stand-in reports ready before Tilt does, so Tilt is awaited by its container.
    const proc = await busy(root, "up", "dev");
    const deadline = Date.now() + 15_000;
    while (stage === "tilt" && !names().includes("network/localnet-dev_default")) { assert(Date.now() < deadline); await Bun.sleep(20); }
    if (stage === "tilt") while (ProjectOperation.inspect(root, storePath)?.operation) { assert(Date.now() < deadline); await Bun.sleep(20); }
    addForeign(engine);
    const launch = ProjectOperation.inspect(root, storePath)!.launches.at(-1)!;
    assert(launch.phase === "running");
    if (killed === "both") process.kill(launch.supervisorPid, "SIGKILL");
    proc.kill("SIGKILL");
    await proc.exited;
    if (killed === "both") expect((await ok(root, "status")).project.phase).toBe("running");
    unlinkSync(path.join(root, "planned-container"));
    for (const file of ["block-docker", "block-k3d"]) rmSync(path.join(root, file), { force: true });
    expect((await ok(root, "down", "--delete-cluster", "--clean")).project).toBeNull();
    expect(processAbsent(-launch.groupId)).toBe(true);
    expect(names()).toEqual(FOREIGN);
  }, 60_000);
}

test("a name that somebody else's Compose project uses is refused, and down leaves it alone", async () => {
  const { project, ok, silo, names, engine } = await world("taken");
  const root = project("dev");
  await ok(root, "env", "dev");
  addObject(engine, "container", "their-web", { labels: { "com.docker.compose.project": "localnet-dev" } });
  const refused = await silo(root, "ci");
  expect(refused).toMatchObject({ exitCode: 1, result: { code: "NAME_CONFLICT" } });
  expect(refused.result.message).toContain("their-web");
  await ok(root, "down", "--clean");
  expect(names()).toEqual(["container/their-web"]);
}, 60_000);

test("a cleanup that failed halfway finishes when it runs again", async () => {
  const { project, ok, silo, names, engine } = await world("retry");
  const root = project("dev", { k3d: true });
  await ok(root, "ci", "dev");
  writeFileSync(path.join(engine, "keep.k3d-localnet-dev"), "");
  const failed = await silo(root, "down", "--delete-cluster", "--clean");
  expect(failed.exitCode).toBe(1);
  expect(failed.result.message).toContain("network k3d-localnet-dev ");
  expect((await ok(root, "status"))).toMatchObject({ cleanupRequired: true, project: { phase: "cleanup-required", problem: failed.result.message } });
  expect((await silo(root, "ci")).result.code).toBe("CLEANUP_REQUIRED");
  unlinkSync(path.join(engine, "keep.k3d-localnet-dev"));
  await ok(root, "down", "--delete-cluster", "--clean");
  expect(names()).toEqual([]);
}, 60_000);

test("an image cache that somebody else's container uses is kept, with the record", async () => {
  const { project, ok, silo, names, engine } = await world("borrowed");
  const root = project("dev", { k3d: true });
  await ok(root, "ci", "dev");
  addObject(engine, "container", "borrower", { volumes: ["k3d-localnet-dev-images"], running: false });
  const refused = await silo(root, "down", "--delete-cluster", "--clean");
  expect(refused.exitCode).toBe(1);
  expect(refused.result.message).toContain("borrower (");
  expect(names()).toEqual(["container/borrower", "volume/k3d-localnet-dev-images"]);
  expect((await ok(root, "status")).project.phase).toBe("cleanup-required");
  unlinkSync(path.join(engine, "container.borrower.json"));
  await ok(root, "down", "--delete-cluster", "--clean");
  expect(names()).toEqual([]);
}, 60_000);

test("without its Docker engine, status works, down refuses, and --without-docker drops the record", async () => {
  const { project, ok, silo, names, engine } = await world("engine");
  const root = project("dev"), gone = project("gone");
  await ok(root, "ci", "dev");
  const { projectId } = (await ok(gone, "ci", "gone")).project;
  rmSync(gone, { recursive: true });
  const before = names();

  writeFileSync(path.join(engine, "off"), "");
  expect((await ok(root, "status")).project.phase).toBe("retained");
  expect((await silo(root, "down", "--clean")).result.code).toBe("ENGINE_UNAVAILABLE");
  unlinkSync(path.join(engine, "off"));
  writeFileSync(path.join(engine, "engine-id"), "another-engine");
  expect((await silo(root, "down", "--clean")).result.code).toBe("ENGINE_CHANGED");
  expect((await silo(root, "ci")).result.code).toBe("ENGINE_CHANGED");
  expect((await silo(root, "release", projectId)).result.code).toBe("ENGINE_CHANGED");
  expect((await silo(root, "down", "--without-docker")).result.code).toBe("INVALID_ARGUMENT");

  const dropped = await silo(root, "down", "--clean", "--without-docker");
  expect(dropped).toMatchObject({ exitCode: 0, result: { project: null } });
  expect(dropped.stderr).toContain("Docker was not checked");
  await ok(root, "release", projectId, "--without-docker");
  expect((await ok(root, "status", "--list")).projects).toEqual([]);
  expect(names()).toEqual(before);
}, 60_000);

test("prune cleans up every project whose folder is gone, goes on after a failure and leaves the others", async () => {
  const { home, project, ok, silo, names, engine, storePath } = await world("prune");
  const live = project("live"), first = project("first", { k3d: true }), second = project("second");
  await ok(live, "ci", "live");
  const kept = (await ok(first, "ci", "first")).project.projectId;
  const cleaned = (await ok(second, "ci", "second")).project.projectId;
  for (const root of [first, second]) rmSync(root, { recursive: true });
  writeFileSync(path.join(engine, "keep.k3d-localnet-first-server-0"), "");
  // Silo 1.4 kept retired records, and one of them can have a live project's path.
  const db = new Database(storePath);
  try { db.query("INSERT INTO projects (id, root, digest, physical_root, retired) SELECT 'retired-record', root, digest, physical_root, 1 FROM projects WHERE root LIKE '%/live'").run(); }
  finally { db.close(); }

  const result = await silo(home, "prune");
  expect(result.exitCode).toBe(1);
  expect(result.result).toMatchObject({ schemaVersion: 1, changed: true, failed: [{ projectId: kept, code: "CLEANUP_REQUIRED" }] });
  expect(result.result.pruned.map(({ projectId }: { projectId: string }) => projectId).sort()).toEqual([cleaned, "retired-record"].sort());
  expect(names().filter(name => name.includes("second"))).toEqual([]);

  unlinkSync(path.join(engine, "keep.k3d-localnet-first-server-0"));
  expect(await ok(home, "prune")).toMatchObject({ changed: true, pruned: [{ projectId: kept }], failed: [] });
  expect(await ok(home, "prune")).toMatchObject({ changed: false, pruned: [], failed: [] });
  expect(names()).toEqual(["container/localnet-live-web-1", "network/localnet-live_default"]);
  expect((await ok(live, "status")).project.phase).toBe("retained");
}, 90_000);

test("a project that silo 1.4 left running is stopped and cleaned", async () => {
  const { project, ok, busy, names, storePath } = await world("adopted");
  const root = project("dev");
  unlinkSync(path.join(root, "quick-ci"));
  const proc = await busy(root, "up", "dev");
  const deadline = Date.now() + 15_000;
  while (ProjectOperation.inspect(root, storePath)!.operation) { assert(Date.now() < deadline); await Bun.sleep(20); }
  storeAsRelease14(storePath);
  const bytes = readFileSync(storePath);
  const { project: seen } = await ok(root, "status");
  expect(seen).toMatchObject({ phase: "running", generation: 1 });
  expect(readFileSync(storePath)).toEqual(bytes);
  const launch = seen.launches.at(-1);
  expect((await ok(root, "down")).project.phase).toBe("stopped");
  expect(processAbsent(-launch.groupId)).toBe(true);
  await proc.exited;
  expect(names()).toEqual([]);
  expect((await ok(root, "down", "--clean")).project).toBeNull();
}, 60_000);

test("a changed Docker engine does not hold a project that never started", async () => {
  const { project, ok, engine } = await world("fresh-engine");
  const root = project("dev");
  const { allocation } = (await ok(root, "env", "dev")).project;
  writeFileSync(path.join(engine, "engine-id"), "after-a-reset");
  expect((await ok(root, "ci")).project.allocation).toMatchObject({ engine: { id: "after-a-reset" }, state: { ports: allocation.state.ports } });
}, 60_000);

test("a project of silo 1.4 that never started leaves somebody else's objects alone", async () => {
  const { project, ok, names, engine, storePath } = await world("adopted-unstarted");
  const root = project("dev");
  await ok(root, "env", "dev");
  storeAsRelease14(storePath);
  const db = new Database(storePath);
  // Its --clean met these objects, refused, and asked for cleanup.
  try { db.query("UPDATE allocations SET phase = 'cleanup-required'").run(); } finally { db.close(); }
  const theirs = { labels: { "com.docker.compose.project": "localnet-dev" } };
  addObject(engine, "network", "localnet-dev_default", theirs);
  addObject(engine, "container", "their-web", theirs);
  await ok(root, "down", "--clean");
  expect(names()).toEqual(["container/their-web", "network/localnet-dev_default"]);
}, 60_000);

test("an engine that changes during a cleanup keeps the record", async () => {
  const { project, ok, silo, names, engine } = await world("switched");
  const root = project("dev");
  await ok(root, "ci", "dev");
  const before = names();
  writeFileSync(path.join(engine, "switch"), "");
  expect((await silo(root, "down", "--clean")).result.code).toBe("ENGINE_CHANGED");
  for (const file of ["switch", "engine-id"]) unlinkSync(path.join(engine, file));
  expect(names()).toEqual(before);
  expect((await ok(root, "status")).project.phase).toBe("cleanup-required");
  await ok(root, "down", "--clean");
  expect(names()).toEqual([]);
}, 60_000);

test("a start after a crash of a running project asks for down first", async () => {
  const { project, ok, silo, busy, storePath } = await world("crashed-up");
  const root = project("dev");
  unlinkSync(path.join(root, "quick-ci"));
  const proc = await busy(root, "up", "dev");
  const deadline = Date.now() + 15_000;
  while (ProjectOperation.inspect(root, storePath)!.operation) { assert(Date.now() < deadline); await Bun.sleep(20); }
  const launch = ProjectOperation.inspect(root, storePath)!.launches.at(-1)!;
  assert(launch.phase === "running");
  for (const pid of [launch.supervisorPid, proc.pid, -launch.groupId]) process.kill(pid, "SIGKILL");
  await proc.exited;
  while (!processAbsent(-launch.groupId)) { assert(Date.now() < deadline); await Bun.sleep(20); }
  expect((await silo(root, "up")).result.code).toBe("CLEANUP_REQUIRED");
  expect((await ok(root, "status")).project.phase).toBe("cleanup-required");
  await ok(root, "down", "--clean");
}, 60_000);

test("prune takes no --without-docker, goes past a folder it may not look at, and drops a record left by a crash", async () => {
  const { home, project, ok, silo, storePath } = await world("prune-edges");
  const hidden = path.join(home, "hidden");
  mkdirSync(hidden);
  const inside = project("hidden/inside"), gone = project("gone"), crashed = project("crashed");
  await ok(inside, "env", "inside");
  const { projectId } = (await ok(gone, "env", "gone")).project;
  const { projectId: unreadable } = (await ok(inside, "status")).project;
  const child = Bun.spawn(["/usr/bin/true"]);
  await child.exited;
  const db = new Database(storePath);
  try {
    db.query("INSERT INTO projects (id, root, digest, physical_root, operation_token, operation_pid) VALUES ('crashed-record', ?, 'crashed', 'path:crashed', 'token', ?)").run(crashed, child.pid);
  } finally { db.close(); }
  for (const root of [gone, crashed]) rmSync(root, { recursive: true });
  expect((await silo(home, "prune", "--without-docker")).result.code).toBe("INVALID_ARGUMENT");
  expect((await ok(home, "status", "--list")).projects).toHaveLength(2);
  chmodSync(hidden, 0o000);
  try {
    const { exitCode, result } = await silo(home, "prune");
    // Root may look everywhere, so there the folder simply exists.
    const failed = process.getuid!() === 0 ? [] : [{ projectId: unreadable }];
    expect({ exitCode, result }).toMatchObject({ exitCode: failed.length, result: { failed } });
    expect(result.pruned.map((entry: { projectId: string }) => entry.projectId).sort()).toEqual([projectId, "crashed-record"].sort());
  } finally { chmodSync(hidden, 0o755); }
}, 60_000);

test("a generated file that cannot be deleted is named in status, and the next run finishes", async () => {
  if (process.getuid!() === 0) return;
  const { project, ok, silo } = await world("read-only");
  const root = project("dev");
  await ok(root, "env", "dev");
  chmodSync(root, 0o555);
  try {
    expect((await silo(root, "down", "--clean")).exitCode).toBe(1);
    expect((await ok(root, "status")).project.problem).toContain("EACCES");
  } finally { chmodSync(root, 0o755); }
  expect((await ok(root, "down", "--clean")).project).toBeNull();
}, 60_000);
