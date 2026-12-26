import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectOperation, processAbsent } from "../core/lease_store";
import { withTimeout } from "../utils/timeout";
import { Database } from "bun:sqlite";
import { startOwnedCommand } from "../core/owned_command";
import { privateAccount } from "../core/fixtures/private_account";
import { resourceReceiptKey } from "../core/lease_types";

let base: string;
let account: string;
let bin: string;

beforeAll(async () => {
  base = mkdtempSync(path.join(os.tmpdir(), "silo-ci-interrupt-"));
  account = path.join(base, "account");
  bin = path.join(base, "bin");
  mkdirSync(account);
  mkdirSync(bin);
  writeFileSync(path.join(bin, "tilt"), "#!/bin/sh\nprintf ready > ready\nif test -f reconcile-probe; then touch cancel-probe; exit 0; fi\nif test -f quick-ci; then exit 0; fi\nexec sleep 60\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh
if test -f cancel-probe; then echo $$ > probe.pid; printf ready > probe-ready; exec sleep 60; fi
if test -f k3d-fixture; then exec bun ${JSON.stringify(path.resolve(import.meta.dir, "fixtures/docker.ts"))} "$@"; fi
if test -f setup-block; then echo $$ > setup.pid; printf ready > setup-ready; sleep 3; fi
case "$*" in
  'context inspect --format {{.Endpoints.docker.Host}}') echo unix:///private-fixture.sock ;;
  'info --format {{json .}}') echo '{"ID":"fixture-engine","OSType":"linux"}' ;;
  'network ls --no-trunc --format {{json .}}') echo '{"ID":"bridge-id","Name":"bridge"}' ;;
  'network inspect bridge-id') echo '[{"Id":"bridge-id","Name":"bridge"}]' ;;
  'container ls -a --no-trunc --format {{json .}}'|'volume ls --format {{json .}}') ;;
  'container ls -a --no-trunc --filter '*|'network ls --no-trunc --filter '*|'volume ls --filter '*) ;;
  *) echo "Unexpected Docker fixture request: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "k3d"), `#!/bin/sh
if test "$2" = list; then echo "[]"; exit; fi
if test -f tools-fixture; then exec bun ${JSON.stringify(path.resolve(import.meta.dir, "fixtures/k3d.ts"))} "$@"; fi
echo $$ > tool.pid; printf ready > ready; exec sleep 60
`, { mode: 0o755 });
  // Account lookup uses a private store; status import can pause at an explicit
  // fixture marker to expose the final-result signal window. Other behavior is
  // production code, with shell stand-ins at the Docker and Tilt boundaries.
  const statusDelay: Bun.BunPlugin = {
    name: "status-delay",
    setup(build) {
      build.onLoad({ filter: /\/commands\/status\.ts$/ }, async args => ({
        contents: `import * as fixtureFs from "node:fs"; if (fixtureFs.existsSync("delay-final-status")) { fixtureFs.writeFileSync("final-status-ready", "ready"); await Bun.sleep(3000); }\n${await Bun.file(args.path).text()}`,
        loader: "ts",
      }));
    },
  };
  const build = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../cli.ts")], target: "bun", outdir: base, plugins: [privateAccount(account), statusDelay] });
  if (!build.success) throw new AggregateError(build.logs, "Private CLI build failed");
}, 60_000);

afterAll(() => { if (base) rmSync(base, { recursive: true }); });

const waitFor = async (condition: () => boolean): Promise<void> => {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Interrupted command did not reach the expected condition");
    await Bun.sleep(20);
  }
};

test("releases an allocated project's claims and history after its root is deleted", () => {
  const root = path.join(base, "release");
  const config = path.join(root, "silo.toml");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, DOCKER_HOST: "unix:///private-fixture.sock" };
  const invoke = (...args: string[]) => Bun.spawnSync([process.execPath, path.join(base, "cli.js"), ...args, "--json"], {
    cwd: base, env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });
  mkdirSync(root);
  const canonicalRoot = realpathSync(root);
  writeFileSync(config, 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  expect(invoke("env", "release", "--config", config).exitCode).toBe(0);
  writeFileSync(config, 'version = 1\n[ports]\nTILT_PORT = "random"\n# new configuration\n');
  const reservation = invoke("env", "release", "--force", "--config", config);
  expect(reservation.exitCode, reservation.stderr.toString()).toBe(0);
  const { projectId, generation, allocation } = JSON.parse(reservation.stdout.toString()).project;
  expect(generation).toBe(2);
  const port = allocation.state.ports.TILT_PORT;
  rmSync(root, { recursive: true });

  const down = invoke("down", "--clean", "--config", config);
  expect(down.exitCode).toBe(1);
  expect(JSON.parse(down.stdout.toString()).message).toContain("ENOENT");
  expect(JSON.parse(invoke("prune").stdout.toString())).toMatchObject({ changed: false, pruned: [] });

  const db = new Database(path.join(account, ".silo/leases.sqlite"), { readonly: true });
  try {
    const history = () => db.query("SELECT generation FROM allocations WHERE project_id = ? ORDER BY generation").all(projectId);
    const claims = () => db.query("SELECT resource FROM claims WHERE project_id = ? AND domain = 'host-port'").all(projectId);
    expect(history()).toEqual([{ generation: 1 }, { generation: 2 }]);
    expect(claims()).toEqual([{ resource: String(port) }]);
    const release = invoke("release", projectId);
    expect(release.exitCode, release.stderr.toString()).toBe(0);
    expect(release.stdout.toString()).toContain('"released"');
    expect(JSON.parse(release.stdout.toString())).toEqual({ schemaVersion: 1, changed: true, released: { projectId, root: canonicalRoot, generation } });
    expect(history()).toEqual([]);
    expect(claims()).toEqual([]);
  } finally { db.close(); }

  const listing = JSON.parse(invoke("status", "--list").stdout.toString());
  expect(listing.projects.some((project: { projectId: string }) => project.projectId === projectId)).toBe(false);
  mkdirSync(root);
  writeFileSync(config, `version = 1\n[ports]\nTILT_PORT = ${port}\n`);
  const reuse = invoke("env", "release", "--config", config);
  expect(reuse.exitCode, reuse.stderr.toString()).toBe(0);
  const reused = JSON.parse(reuse.stdout.toString()).project;
  expect(reused.projectId).not.toBe(projectId);
  expect(reused.allocation.state.ports.TILT_PORT).toBe(port);
}, 25_000);

test("large JSON results survive a reader that starts late", async () => {
  const root = path.join(base, "large-output");
  mkdirSync(root);
  const source = 'version = 1\n[ports]\nTILT_PORT = "random"\n#' + "x".repeat(940_000) + "\n";
  writeFileSync(path.join(root, "silo.toml"), source);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, SILO_PORT_REGISTRY_DIR: path.join(account, "registry") };
  const command = [process.execPath, path.join(base, "cli.js")];
  for (const args of [["env", "large-output", "--json"], ["status", "--json"]]) {
    const proc = Bun.spawn([...command, ...args], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 45_000 });
    writeFileSync(path.join(root, `${args[0]}.pid`), String(proc.pid));
    const errors = new Response(proc.stderr).text();
    try {
      await Bun.sleep(2000);
      const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), errors]);
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
      const result = JSON.parse(stdout);
      expect(result.schemaVersion).toBe(1);
      expect(result.project.allocation.configSource).toBe(source);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      await proc.exited;
      await errors;
    }
  }
  const down = Bun.spawn([...command, "down", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const [exitCode, stdout] = await Promise.all([down.exited, new Response(down.stdout).text()]);
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout).project).toBeNull();
}, 120_000);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`ci --json emits one complete result on ${signal} and status observes its dead launch without mutating ownership`, async () => {
    const root = path.join(base, signal);
    mkdirSync(root);
    writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
    const storePath = path.join(account, ".silo/leases.sqlite");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, SILO_PORT_REGISTRY_DIR: path.join(account, "registry") };
    const command = [process.execPath, path.join(base, "cli.js")];
    const proc = Bun.spawn([...command, "ci", signal.toLowerCase(), "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
    const output = new Response(proc.stdout).text();
    const errors = new Response(proc.stderr).text();
    try {
      await waitFor(() => existsSync(path.join(root, "ready")) || proc.exitCode !== null);
      if (proc.exitCode !== null) throw new Error(`CLI exited before Tilt: ${await output}\n${await errors}`);
      const launch = ProjectOperation.inspect(root, storePath)!.launches[0]!;
      expect(launch.phase).toBe("granted");
      proc.kill(signal);
      const [exitCode, stdout] = await withTimeout({ result: Promise.all([proc.exited, output]), cancel: () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM"); } }, 15_000, "interrupted CLI output");
      expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
      await waitFor(() => processAbsent(launch.supervisorPid!) && processAbsent(-launch.groupId!));
      const before = ProjectOperation.inspect(root, storePath)!;
      const bytes = readFileSync(storePath);
      const status = Bun.spawn([...command, "status", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
      const [statusExit, statusOutput, statusErrors] = await Promise.all([status.exited, new Response(status.stdout).text(), new Response(status.stderr).text()]);
      expect({ statusExit, statusErrors }).toEqual({ statusExit: 0, statusErrors: "" });
      const result = JSON.parse(statusOutput);
      expect(result.project).toEqual(before);
      expect(result.project.claims.length).toBeGreaterThan(0);
      expect(result.launchStatus).toMatchObject([{ launchId: launch.id, state: "completed", groupsAbsent: true, completion: { started: true, exitCode: 143 } }]);
      expect(result.cleanupRequired).toBe(true);
      expect(readFileSync(storePath)).toEqual(bytes);
      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, code: "INTERRUPTED", signal });
      if (signal === "SIGINT") {
        const db = new Database(storePath);
        const completion = before.completions.find(c => c.launchId === launch.id)!;
        const key = [before.projectId, before.generation, launch.id] as const;
        try {
          db.query("DELETE FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?").run(...key);
          const missing = Bun.spawn([...command, "status", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
          const missingResult = JSON.parse(await new Response(missing.stdout).text());
          expect(await missing.exited).toBe(0);
          expect(missingResult.launchStatus).toMatchObject([{ state: "terminated", groupsAbsent: true, completion: null }]);
          expect(missingResult.cleanupRequired).toBe(true);
          expect(missingResult.project.launches).toEqual(before.launches);
          db.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(...key, JSON.stringify({ ...completion, projectId: "another-project" }));
          const foreign = Bun.spawn([...command, "status", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
          const foreignResult = JSON.parse(await new Response(foreign.stdout).text());
          expect(await foreign.exited).toBe(1);
          expect(foreignResult).toMatchObject({ schemaVersion: 1, code: "COMPLETION_PROVENANCE_MISMATCH" });
          expect(foreignResult.message).toContain("Completion provenance differs from the grant");
        } finally {
          db.query("INSERT OR REPLACE INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(...key, JSON.stringify(completion));
          db.close();
        }
      }
      const retry = Bun.spawn([...command, "ci", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
      const [retryExit, retryOutput, retryErrors] = await Promise.all([retry.exited, new Response(retry.stdout).text(), new Response(retry.stderr).text()]);
      expect(retryExit, `Retry exited ${retryExit}\nstdout: ${retryOutput}\nstderr: ${retryErrors}`).toBe(1);
      expect(JSON.parse(retryOutput)).toMatchObject({ code: "BUSY" });
      const recover = Bun.spawn([...command, "down", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      const [recoverExit, recoverOutput, recoverErrors] = await Promise.all([recover.exited, new Response(recover.stdout).text(), new Response(recover.stderr).text()]);
      if (recoverExit !== 0) throw new Error(`Recovery failed: ${recoverOutput}\n${recoverErrors}`);
      expect(recoverExit).toBe(0);
      expect(JSON.parse(recoverOutput).project).toBeNull();
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      await proc.exited;
      await errors;
      const launches = ProjectOperation.inspect(root, storePath)?.launches ?? [];
      await waitFor(() => launches.every(l => l.supervisorPid === null || (processAbsent(l.supervisorPid) && processAbsent(-l.groupId!))));
    }
  }, 45_000);
}

for (const stage of ["setup", "final-status"] as const) {
  test(`ci interruption during ${stage} emits one JSON object with the matching operation lifetime`, async () => {
    const root = path.join(base, stage);
    mkdirSync(root);
    writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
    const marker = stage === "setup" ? "setup-block" : "delay-final-status";
    writeFileSync(path.join(root, marker), "");
    writeFileSync(path.join(root, "quick-ci"), "");
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, SILO_PORT_REGISTRY_DIR: path.join(account, "registry") };
    const command = [process.execPath, path.join(base, "cli.js")];
    const proc = Bun.spawn([...command, "ci", stage, "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
    const output = new Response(proc.stdout).text();
    const errors = new Response(proc.stderr).text();
    try {
      const ready = stage === "setup" ? "setup-ready" : "final-status-ready";
      await waitFor(() => existsSync(path.join(root, ready)) || proc.exitCode !== null);
      if (proc.exitCode !== null) throw new Error(`CLI exited before ${stage}: ${await output}\n${await errors}`);
      proc.kill("SIGTERM");
      const [exitCode, stdout] = await Promise.all([proc.exited, output]);
      expect(exitCode).toBe(143);
      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, code: "INTERRUPTED", signal: "SIGTERM" });
      unlinkSync(path.join(root, marker));
      const status = Bun.spawn([...command, "status", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
      const [statusExit, statusOutput] = await Promise.all([status.exited, new Response(status.stdout).text()]);
      expect(statusExit).toBe(0);
      const result = JSON.parse(statusOutput);
      expect(result.operationOwnerAbsent).toBe(stage === "setup");
      expect(result.cleanupRequired).toBe(stage === "setup");
      if (stage === "final-status") expect(result.project.operation).toBe(null);
      const retry = Bun.spawn([...command, "ci", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      const [retryExit, retryOutput, retryErrors] = await Promise.all([retry.exited, new Response(retry.stdout).text(), new Response(retry.stderr).text()]);
      const retryDiagnostic = `Retry exited ${retryExit}\nstdout: ${retryOutput}\nstderr: ${retryErrors}`;
      if (stage === "setup") {
        expect(retryExit, retryDiagnostic).toBe(1);
        expect(JSON.parse(retryOutput)).toMatchObject({ code: "BUSY" });
      } else {
        expect(retryExit, retryDiagnostic).toBe(0);
        expect(JSON.parse(retryOutput).project.operation).toBe(null);
      }
      const down = Bun.spawn([...command, "down", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 });
      const [downExit, downOutput] = await Promise.all([down.exited, new Response(down.stdout).text()]);
      if (downExit !== 0) throw new Error(downOutput);
      expect(JSON.parse(downOutput).project).toBeNull();
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      await proc.exited;
      await errors;
      if (stage === "setup" && existsSync(path.join(root, "setup.pid"))) {
        await waitFor(() => processAbsent(Number(readFileSync(path.join(root, "setup.pid"), "utf8"))));
      }
    }
  }, 45_000);
}

for (const phase of ["hook", "k3d-create", "tilt", "tilt-reconcile"] as const) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    test(`up ${phase} stops its owned group on first ${signal}, reports interruption and recovers through down`, async () => {
      const root = path.join(base, `up-${phase}-${signal}`);
      mkdirSync(root);
      const extra = phase === "hook" ? '[hooks]\npre-up = ["echo $$ > tool.pid; printf ready > ready; exec sleep 60"]\n' :
        phase === "k3d-create" ? '[k3d]\nenabled = true\n' : '';
      if (phase === "k3d-create") writeFileSync(path.join(root, "k3d-fixture"), "");
      if (phase === "tilt-reconcile") writeFileSync(path.join(root, "reconcile-probe"), "");
      writeFileSync(path.join(root, "silo.toml"), `version = 1\n${extra}[ports]\nTILT_PORT = "random"\n`);
      const storePath = path.join(account, ".silo/leases.sqlite");
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, DOCKER_HOST: "unix:///private-fixture.sock" };
      const command = [process.execPath, path.join(base, "cli.js")];
      const proc = Bun.spawn([...command, "up", `${phase}-${signal.toLowerCase()}`, "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
      writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
      const output = new Response(proc.stdout).text();
      const errors = new Response(proc.stderr).text();
      try {
        await waitFor(() => existsSync(path.join(root, phase === "tilt-reconcile" ? "probe-ready" : "ready")) || proc.exitCode !== null);
        if (proc.exitCode !== null) throw new Error(`Exited before ${phase}: ${await output}\n${await errors}`);
        const before = ProjectOperation.inspect(root, storePath)!;
        const launch = before.launches.find(l => l.kind === (phase === "hook" ? "hook-pre-up" : phase === "k3d-create" ? "k3d-cluster-create" : "tilt-up"))!;
        expect(launch.phase).toBe(phase === "tilt-reconcile" ? "exited" : "granted");
        const start = Date.now();
        process.kill(-proc.pid, signal);
        const [exitCode, stdout] = await withTimeout({ result: Promise.all([proc.exited, output]), cancel: () => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); } }, 12_000, "up interrupt deadline");
        expect(Date.now() - start).toBeLessThan(11_000);
        expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
        expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, code: "INTERRUPTED", signal });
        expect(JSON.parse(stdout).message).toContain("silo down");
        await waitFor(() => processAbsent(launch.supervisorPid!) && processAbsent(-launch.groupId!));
        const after = ProjectOperation.inspect(root, storePath)!;
        expect(after.claims).toEqual(before.claims);
        const status = Bun.spawn([...command, "status", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
        const [statusCode, statusOutput] = await Promise.all([status.exited, new Response(status.stdout).text()]);
        expect(statusCode).toBe(0);
        const { phase: recordedPhase, problem } = JSON.parse(statusOutput).project;
        expect({ phase: recordedPhase, problem }).toEqual({ phase: "cleanup-required", problem: JSON.parse(stdout).message });
        if (phase === "tilt-reconcile") unlinkSync(path.join(root, "cancel-probe"));
        const recover = Bun.spawn([...command, "down", "--delete-cluster", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
        const [recovered, recoveredOutput, recoveredErrors] = await Promise.all([recover.exited, new Response(recover.stdout).text(), new Response(recover.stderr).text()]);
        expect(recovered, `${recoveredOutput}\n${recoveredErrors}`).toBe(0);
        expect(JSON.parse(recoveredOutput).project).toBeNull();
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        await proc.exited;
        await errors;
        await waitFor(() => (ProjectOperation.inspect(root, storePath)?.launches ?? []).every(l => l.supervisorPid === null || (processAbsent(l.supervisorPid) && processAbsent(-l.groupId!))));
      }
    }, 45_000);
  }
}

/**
 * Leaves an owned image cache and a k3d tools container behind: `up` is
 * interrupted while its cluster create runs, after the cache was created.
 */
const interruptedClusterUp = async (label: string, toolsMode: string) => {
  const root = path.join(base, label);
  mkdirSync(root);
  writeFileSync(path.join(root, "tools-fixture"), toolsMode);
  writeFileSync(path.join(root, "k3d-fixture"), "");
  writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[k3d]\nenabled = true\n[ports]\nTILT_PORT = "random"\n');
  const storePath = path.join(account, ".silo/leases.sqlite");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, DOCKER_HOST: "unix:///private-fixture.sock" };
  const command = [process.execPath, path.join(base, "cli.js")];
  const proc = Bun.spawn([...command, "up", label, "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
  writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
  const output = new Response(proc.stdout).text();
  const errors = new Response(proc.stderr).text();
  try {
    await waitFor(() => existsSync(path.join(root, "ready")) || proc.exitCode !== null);
    if (proc.exitCode !== null) throw new Error(`Exited before tools creation: ${await output}\n${await errors}`);
    const before = ProjectOperation.inspect(root, storePath)!;
    const launch = before.launches.find(l => l.kind === "k3d-cluster-create")!;
    process.kill(-proc.pid, "SIGINT");
    expect(await proc.exited).toBe(130);
    expect(JSON.parse(await output).code).toBe("INTERRUPTED");
    await waitFor(() => processAbsent(launch.supervisorPid!) && processAbsent(-launch.groupId!));
    return { root, storePath, env, command, before };
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
    await proc.exited;
    await output;
    await errors;
  }
};

for (const mode of ["owned", "cluster", "role", "app", "owner", "generation", "mount", "cache-token", "audit-cache", "hook"] as const) {
  test(`partial k3d tools cleanup requires the finished creator and the owned cache: ${mode}`, async () => {
    const { root, storePath, env, command, before } = await interruptedClusterUp(`tools-${mode}`, mode);
    const launch = before.launches.find(l => l.kind === "k3d-cluster-create")!;
    {
      const tools = readFileSync(path.join(root, "tools.json"));
      if (mode === "cache-token") {
        const cache = JSON.parse(readFileSync(path.join(root, "cache.json"), "utf8"));
        cache.Labels["io.silo.creation"] = "replacement";
        writeFileSync(path.join(root, "cache.json"), JSON.stringify(cache));
      } else if (mode === "audit-cache") {
        const receipt = before.resources.find(r => r.kind === "volume")!;
        const observed = { kind: "volume" as const, source: "k3d" as const, authority: "observed" as const,
          name: receipt.name, id: receipt.id, createdAt: receipt.createdAt, labels: receipt.labels };
        const db = new Database(storePath);
        try { db.query("UPDATE resources SET receipt = ?, receipt_key = ? WHERE project_id = ? AND kind = 'volume'").run(JSON.stringify(observed), resourceReceiptKey(observed), before.projectId); }
        finally { db.close(); }
      } else if (mode === "hook") {
        // A completed hook with the same argv is not k3d creation provenance.
        // Seed this durable input at the store seam; the production parser and
        // reconciliation path decide whether it conveys authority.
        const db = new Database(storePath);
        try {
          const row = db.query<{ receipt: string }, [string]>("SELECT receipt FROM launches WHERE id = ?").get(launch.id)!;
          db.query("UPDATE launches SET receipt = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(row.receipt), kind: "hook-pre-up", effect: "hook" }), launch.id);
        } finally { db.close(); }
      }
      const recover = Bun.spawn([...command, "down", "--delete-cluster", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
      const [exitCode, stdout, stderr] = await Promise.all([recover.exited, new Response(recover.stdout).text(), new Response(recover.stderr).text()]);
      if (mode === "owned") {
        expect(exitCode, stdout + stderr).toBe(0);
        expect(JSON.parse(stdout).project).toBeNull();
        expect(existsSync(path.join(root, "tools.json"))).toBe(false);
        expect(existsSync(path.join(root, "cache.json"))).toBe(false);
      } else {
        expect(exitCode, stdout + stderr).toBe(1);
        expect(JSON.parse(stdout).code).toBe(mode === "cache-token" ? "CLEANUP_REQUIRED" : "NAME_CONFLICT");
        expect(readFileSync(path.join(root, "tools.json"))).toEqual(tools);
        expect(ProjectOperation.inspect(root, storePath)!.claims).toEqual(before.claims);
        expect(ProjectOperation.inspect(root, storePath)!.resources.some(r => r.kind === "container")).toBe(false);
      }
    }
  }, 45_000);
}

test("a container borrowing the owned image cache is named with the next step in down and status", async () => {
  const { root, env, command } = await interruptedClusterUp("cache-borrower", "owned");
  const cache = JSON.parse(readFileSync(path.join(root, "cache.json"), "utf8"));
  const borrowerId = "b".repeat(64);
  writeFileSync(path.join(root, "borrower.json"), JSON.stringify({
    Id: borrowerId, Name: "/peer-borrower", Created: "2026-01-01T00:00:02Z", Config: { Labels: {} },
    HostConfig: { Binds: [`${cache.Name}:/cache`] }, Mounts: [{ Type: "volume", Name: cache.Name, Destination: "/cache" }],
    State: { Running: true }, NetworkSettings: { Ports: {} },
  }));
  const run = (args: string[]) => Bun.spawnSync([...command, ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  const nextStep = "rerun down --delete-cluster --clean";

  const refused = run(["down", "--delete-cluster", "--clean", "--json"]);
  expect(refused.exitCode, refused.stderr.toString()).toBe(1);
  const { code, message } = JSON.parse(refused.stdout.toString());
  expect(code).toBe("CLEANUP_REQUIRED");
  expect(message).toContain(borrowerId);
  expect(message).toContain(nextStep);
  expect(message).not.toContain("silo error");
  expect(message.match(/CLEANUP_REQUIRED/g)).toHaveLength(1);
  expect(message).toBe(message.trim());

  const text = run(["down", "--delete-cluster", "--clean"]);
  const diagnostic = text.stderr.toString();
  expect(text.exitCode).toBe(1);
  expect(diagnostic.match(/silo error:/g)).toHaveLength(1);
  expect(diagnostic).toContain(borrowerId);

  const status = run(["status"]);
  const report = status.stdout.toString() + status.stderr.toString();
  expect(status.exitCode, report).toBe(0);
  expect(report).toContain(borrowerId);
  expect(report).toContain(nextStep);
  expect(report).not.toContain("Run down to reconcile");

  unlinkSync(path.join(root, "borrower.json"));
  const retired = run(["down", "--delete-cluster", "--clean", "--json"]);
  expect(retired.exitCode, retired.stdout.toString() + retired.stderr.toString()).toBe(0);
  expect(JSON.parse(retired.stdout.toString()).project).toBeNull();
  expect(existsSync(path.join(root, "cache.json"))).toBe(false);
}, 60_000);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`down cancelled probe reports ${signal} as INTERRUPTED and retains claims until retry`, async () => {
    const root = path.join(base, `down-probe-${signal}`);
    mkdirSync(root);
    writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, DOCKER_HOST: "unix:///private-fixture.sock" };
    const command = [process.execPath, path.join(base, "cli.js")];
    const invoke = async (args: string[]) => {
      const proc = Bun.spawn([...command, ...args, "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
      const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(exitCode, stdout + stderr).toBe(0);
      return JSON.parse(stdout);
    };
    await invoke(["env", `probe-${signal.toLowerCase()}`]);
    // A completed hook requires backend reconciliation during down, even
    // though this fixture created no Docker objects.
    const owner = await ProjectOperation.open(root, {
      storePath: path.join(account, ".silo/leases.sqlite"),
      legacyInputs: { accountHome: account, home: account, registryDir: undefined },
      executorEntrypoint: path.join(base, "cli.js"),
    });
    try {
      const running = await startOwnedCommand(owner, [process.execPath, "-e", ""], { kind: "hook-pre-up", effect: "hook", timeoutMs: 5000 });
      owner.recordCommandResult((await running.exited).launch);
    } finally { owner.finish(); }
    const before = await invoke(["status"]);
    writeFileSync(path.join(root, "cancel-probe"), "");
    const proc = Bun.spawn([...command, "down", "--delete-cluster", "--clean", "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
    const output = new Response(proc.stdout).text();
    const errors = new Response(proc.stderr).text();
    try {
      await waitFor(() => existsSync(path.join(root, "probe-ready")) || proc.exitCode !== null);
      if (proc.exitCode !== null) throw new Error(`Exited before probe: ${await output}\n${await errors}`);
      process.kill(-proc.pid, signal);
      const [exitCode, stdout] = await Promise.all([proc.exited, output]);
      expect(exitCode).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
      expect(JSON.parse(stdout)).toMatchObject({ code: "INTERRUPTED", signal });
      expect(stdout).not.toContain("ENGINE_UNAVAILABLE");
      const status = await invoke(["status"]);
      expect(status.project.claims).toEqual(before.project.claims);
      expect(status.project.phase).toBe("cleanup-required");
      expect(status.project.problem).toContain("interrupted");
      expect(status.project.problem).not.toContain("ENGINE_UNAVAILABLE");
      unlinkSync(path.join(root, "cancel-probe"));
      const recovered = await invoke(["down", "--delete-cluster", "--clean"]);
      expect(recovered.project).toBeNull();
      await waitFor(() => processAbsent(Number(readFileSync(path.join(root, "probe.pid"), "utf8"))));
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
      await proc.exited;
      await errors;
    }
  }, 45_000);
}

test("up interrupted before final status emission cannot select a success result", async () => {
  const root = path.join(base, "up-final-status");
  mkdirSync(root);
  writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  writeFileSync(path.join(root, "quick-ci"), "");
  writeFileSync(path.join(root, "delay-final-status"), "");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account };
  const proc = Bun.spawn([process.execPath, path.join(base, "cli.js"), "up", "up-final-status", "--json"], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
  writeFileSync(path.join(root, "cli.pid"), String(proc.pid));
  const output = new Response(proc.stdout).text();
  const errors = new Response(proc.stderr).text();
  try {
    await waitFor(() => existsSync(path.join(root, "final-status-ready")) || proc.exitCode !== null);
    if (proc.exitCode !== null) throw new Error(`Exited before status: ${await output}\n${await errors}`);
    proc.kill("SIGTERM");
    const [exitCode, stdout] = await Promise.all([proc.exited, output]);
    expect(exitCode).toBe(143);
    expect(JSON.parse(stdout)).toMatchObject({ code: "INTERRUPTED", signal: "SIGTERM" });
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    await proc.exited;
    await errors;
  }
}, 20_000);

for (const startup of ["interrupted", "running"] as const) {
  test(`down after ${startup === "interrupted" ? "a startup interrupted before Tilt" : "a running up"} reports only what it stopped, and up reports each export once`, async () => {
    const root = path.join(base, `progress-${startup}`);
    mkdirSync(root);
    const hook = startup === "interrupted" ? '[hooks]\npre-up = ["printf ready > ready; exec sleep 60"]\n' : "";
    writeFileSync(path.join(root, "silo.toml"), `version = 1\n${hook}[ports]\nTILT_PORT = "random"\n`);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: account, DOCKER_HOST: "unix:///private-fixture.sock" };
    const command = [process.execPath, path.join(base, "cli.js")];
    const progress = (text: string) => text.split("\n").filter(line => line.startsWith("silo "));
    const exported = [`silo info: Generated env file at ${path.join(realpathSync(root), ".localnet.env")}`, "silo info: Wrote lockfile"];
    const up = Bun.spawn([...command, "up", `progress-${startup}`], { cwd: root, env, detached: true, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
    const output = new Response(up.stdout).text();
    const errors = new Response(up.stderr).text();
    try {
      await waitFor(() => existsSync(path.join(root, "ready")) || up.exitCode !== null);
      if (up.exitCode !== null) throw new Error(`up exited early: ${await output}\n${await errors}`);
      if (startup === "interrupted") {
        process.kill(-up.pid, "SIGINT");
        expect(await up.exited).toBe(130);
      }
      const down = Bun.spawn([...command, "down"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
      const [downExit, downOutput, downErrors] = await Promise.all([down.exited, new Response(down.stdout).text(), new Response(down.stderr).text()]);
      expect(downExit, downErrors).toBe(0);
      const stopped = startup === "interrupted" ? "No owned processes were running" : "Stopped";
      expect(progress(downOutput)).toEqual([...exported, `silo info: ${stopped}; allocation remains reserved until down --clean.`]);
      expect(await up.exited).toBe(startup === "interrupted" ? 130 : 0);
      expect(progress(await output).filter(line => exported.includes(line))).toEqual(exported);
      const clean = Bun.spawn([...command, "down", "--clean", "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 25_000 });
      expect(await clean.exited).toBe(0);
    } finally {
      if (up.exitCode === null && up.signalCode === null) process.kill(-up.pid, "SIGKILL");
      await up.exited;
      await errors;
    }
  }, 45_000);
}

const shiftStoreDevices = (storeFile: string, oldDev: string, fakeDev: string, projectIds?: readonly string[]) => {
  const db = new Database(storeFile);
  try {
    const filter = projectIds ? `AND id IN (${projectIds.map(() => "?").join(",")})` : "";
    const projects = db.query<{ id: string; physical_root: string }, string[]>(`SELECT id, physical_root FROM projects WHERE retired = 0 ${filter}`).all(...(projectIds ?? []));
    for (const p of projects) {
      if (p.physical_root.startsWith(`${oldDev}/`)) {
        db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${fakeDev}/${p.physical_root.slice(oldDev.length + 1)}`, p.id);
      }
    }
    const fFilter = projectIds ? `WHERE project_id IN (${projectIds.map(() => "?").join(",")})` : "";
    const files = db.query<{ project_id: string; generation: number; role: string; receipt: string }, string[]>(`SELECT project_id, generation, role, receipt FROM files ${fFilter}`).all(...(projectIds ?? []));
    for (const f of files) {
      const r = JSON.parse(f.receipt) as { target: { parentDevice: string; key: string }; published: { identity: string } | null; pending: { action: string; identity?: string } | null };
      if (r.target.parentDevice === oldDev) {
        r.target.parentDevice = fakeDev;
        r.target.key = `${fakeDev}/${r.target.key.slice(oldDev.length + 1)}`;
      }
      if (r.published?.identity.startsWith(`${oldDev}/`)) r.published.identity = `${fakeDev}/${r.published.identity.slice(oldDev.length + 1)}`;
      if (r.pending?.action === "publish" && r.pending.identity?.startsWith(`${oldDev}/`)) r.pending.identity = `${fakeDev}/${r.pending.identity.slice(oldDev.length + 1)}`;
      db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(r), f.project_id, f.generation, f.role);
    }
    const cFilter = projectIds ? `AND project_id IN (${projectIds.map(() => "?").join(",")})` : "";
    const claims = db.query<{ resource: string; project_id: string; generation: number }, string[]>(`SELECT resource, project_id, generation FROM claims WHERE domain = 'file-target' ${cFilter}`).all(...(projectIds ?? []));
    for (const c of claims) {
      if (c.resource.startsWith(`${oldDev}/`)) {
        db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?")
          .run(`${fakeDev}/${c.resource.slice(oldDev.length + 1)}`, c.resource, c.project_id, c.generation);
      }
    }
  } finally { db.close(); }
};

const cleanLocalEnv = (binDir: string, homeDir: string): Record<string, string | undefined> => {
  const next: Record<string, string | undefined> = { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HOME: homeDir, DOCKER_HOST: "unix:///private-fixture.sock" };
  delete next.CI;
  delete next.GITHUB_ACTIONS;
  delete next.GITHUB_ENV;
  return next;
};

test("CLI device-number recovery covers status/env/down, failed first up with replaced config, legacy 1.4.x no-snapshot manual release, and edited-then-restored snapshot", () => {
  const storeFile = path.join(account, ".silo/leases.sqlite");
  const env = cleanLocalEnv(bin, account);
  const invoke = (cwd: string, ...args: string[]) => Bun.spawnSync([process.execPath, path.join(base, "cli.js"), ...args, "--json"], {
    cwd, env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });

  // 1. V2 (new row): up fails on missing tilt before first export, silo.toml is replaced, st_dev changes -> status & down --clean succeed
  const failedUpRoot = path.join(base, "dev-failed-up");
  mkdirSync(failedUpRoot);
  writeFileSync(path.join(failedUpRoot, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const noTiltBin = path.join(base, "bin-no-tilt");
  mkdirSync(noTiltBin, { recursive: true });
  writeFileSync(path.join(noTiltBin, "docker"), readFileSync(path.join(bin, "docker")), { mode: 0o755 });
  const failedUp = Bun.spawnSync([process.execPath, path.join(base, "cli.js"), "up", "dev-failed-up", "--json"], {
    cwd: failedUpRoot, env: { ...env, PATH: `${noTiltBin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });
  expect(failedUp.exitCode).toBe(1);
  const failedStatusBefore = JSON.parse(invoke(failedUpRoot, "status").stdout.toString());
  const failedId = failedStatusBefore.project.projectId as string;
  expect(failedStatusBefore.project.files.filter((f: { role: string; published: unknown }) => f.role !== "config" && f.published !== null)).toEqual([]);
  unlinkSync(path.join(failedUpRoot, "silo.toml"));
  writeFileSync(path.join(failedUpRoot, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n# replaced\n');
  const devStr = String(statSync(failedUpRoot, { bigint: true }).dev);
  const fakeDev = String(statSync(failedUpRoot, { bigint: true }).dev + 123n);
  shiftStoreDevices(storeFile, devStr, fakeDev, [failedId]);
  const failedStatusAfter = invoke(failedUpRoot, "status");
  expect(failedStatusAfter.exitCode, failedStatusAfter.stderr.toString()).toBe(0);
  expect(JSON.parse(failedStatusAfter.stdout.toString()).project.projectId).toBe(failedId);
  const failedClean = invoke(failedUpRoot, "down", "--clean");
  expect(failedClean.exitCode, failedClean.stderr.toString()).toBe(0);
  expect(JSON.parse(failedClean.stdout.toString()).project).toBeNull();

  // 2. V2 (legacy 1.4.x row without snapshot or rootBirthtimeNs): refuses, and documented move-aside -> release -> move-back -> env recovers cleanly
  const legacyNoSnap = path.join(base, "dev-legacy-nosnap");
  mkdirSync(legacyNoSnap);
  writeFileSync(path.join(legacyNoSnap, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const legFailed = Bun.spawnSync([process.execPath, path.join(base, "cli.js"), "up", "dev-legacy-nosnap", "--json"], {
    cwd: legacyNoSnap, env: { ...env, PATH: `${noTiltBin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });
  expect(legFailed.exitCode).toBe(1);
  const legId = JSON.parse(invoke(legacyNoSnap, "status").stdout.toString()).project.projectId as string;
  const dbLeg = new Database(storeFile);
  try {
    const snapRow = dbLeg.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(legId)!;
    const parsed = JSON.parse(snapRow.snapshot) as Record<string, unknown>;
    delete parsed.rootBirthtimeNs;
    dbLeg.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), legId);
  } finally { dbLeg.close(); }
  shiftStoreDevices(storeFile, devStr, fakeDev, [legId]);
  const legBlocked = invoke(legacyNoSnap, "status");
  expect(legBlocked.exitCode).toBe(1);
  const legErr = JSON.parse(legBlocked.stdout.toString());
  expect(legErr.code).toBe("ROOT_CONFLICT");
  expect(legErr.message).toContain(`silo release ${legId}`);
  const legAside = `${legacyNoSnap}.aside`;
  renameSync(legacyNoSnap, legAside);
  const legReleased = invoke(base, "release", legId);
  expect(legReleased.exitCode, legReleased.stderr.toString()).toBe(0);
  renameSync(legAside, legacyNoSnap);
  const legRealloc = invoke(legacyNoSnap, "env", "dev-legacy-nosnap");
  expect(legRealloc.exitCode, legRealloc.stderr.toString()).toBe(0);
  const legClean = invoke(legacyNoSnap, "down", "--clean");
  expect(legClean.exitCode, legClean.stderr.toString()).toBe(0);

  // 3. V3: edited .localnet.env -> st_dev change -> env fails PATH_CHANGED -> restore bytes -> down --clean succeeds
  const editRoot = path.join(base, "dev-edit-restore");
  mkdirSync(editRoot);
  writeFileSync(path.join(editRoot, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const allocated = invoke(editRoot, "env", "dev-edit-restore");
  expect(allocated.exitCode, allocated.stderr.toString()).toBe(0);
  const editId = JSON.parse(allocated.stdout.toString()).project.projectId as string;
  const envFile = path.join(editRoot, ".localnet.env");
  const original = readFileSync(envFile);
  writeFileSync(envFile, original.toString("utf8") + "# temp\n");
  shiftStoreDevices(storeFile, devStr, fakeDev, [editId]);
  const duringEdit = invoke(editRoot, "env");
  expect(duringEdit.exitCode).toBe(1);
  expect(JSON.parse(duringEdit.stdout.toString()).code).toBe("PATH_CHANGED");
  writeFileSync(envFile, original);
  const afterRestore = invoke(editRoot, "down", "--clean");
  expect(afterRestore.exitCode, afterRestore.stderr.toString()).toBe(0);
  expect(JSON.parse(afterRestore.stdout.toString()).project).toBeNull();
}, 45_000);

test("V6: 61 concurrent worktrees refresh stale st_dev in one store without busy failures", async () => {
  const burstBase = mkdtempSync(path.join(os.tmpdir(), "silo-burst-61-"));
  const burstAccount = path.join(burstBase, "account");
  mkdirSync(burstAccount);
  try {
    const built = await Bun.build({
      entrypoints: [path.resolve(import.meta.dir, "../cli.ts")],
      target: "bun", outdir: burstBase, plugins: [privateAccount(burstAccount)],
    });
    if (!built.success) throw new AggregateError(built.logs, "Burst CLI build failed");
    const burstStore = path.join(burstAccount, ".silo/leases.sqlite");
    const env = cleanLocalEnv(bin, burstAccount);
    const count = 61;
    const roots: string[] = [];
    for (let i = 0; i < count; i++) {
      const root = path.join(burstBase, `wt-${i}`);
      mkdirSync(root);
      writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
      roots.push(root);
      const res = Bun.spawnSync([process.execPath, path.join(burstBase, "cli.js"), "env", `wt-${i}`, "--json"], {
        cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
      });
      expect(res.exitCode, `setup wt-${i}: ${res.stderr.toString()}`).toBe(0);
    }
    const st = statSync(roots[0]!, { bigint: true });
    shiftStoreDevices(burstStore, String(st.dev), String(st.dev + 200n));

    // Fire all 61 concurrent refreshes at once
    const startMs = Date.now();
    const procs = roots.map(root => Bun.spawn([process.execPath, path.join(burstBase, "cli.js"), "env", "--json"], {
      cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 30_000,
    }));
    const results = await Promise.all(procs.map(async (proc, i) => {
      const exitCode = await proc.exited;
      const elapsedMs = Date.now() - startMs;
      return { i, exitCode, elapsedMs, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
    }));
    const failures = results.filter(r => r.exitCode !== 0);
    expect(failures).toEqual([]);
    const slowestMs = Math.max(...results.map(r => r.elapsedMs));
    expect(slowestMs).toBeLessThan(30_000);
    const db = new Database(burstStore, { readonly: true });
    try {
      const stale = db.query<{ count: number }, [string]>("SELECT count(*) AS count FROM projects WHERE retired = 0 AND physical_root NOT LIKE ?").get(`${st.dev}/%`)!.count;
      expect(stale).toBe(0);
    } finally { db.close(); }
  } finally { rmSync(burstBase, { recursive: true }); }
}, 120_000);

test("issue #111: status shows a refused file only while it lasts, and the printed files can be pasted", () => {
  const storeFile = path.join(account, ".silo/leases.sqlite");
  const root = path.join(base, "it's a refused file");
  mkdirSync(root);
  writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const silo = (...args: string[]) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, path.join(base, "cli.js"), ...args], {
      cwd: root, env: cleanLocalEnv(bin, account), stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    return { exitCode, text: `${stdout.toString()}${stderr.toString()}` };
  };
  const edit = () => { for (const file of [".localnet.env", ".silo.lock"]) appendFileSync(path.join(root, file), "\n"); };
  const advisesDown = /run down|use down/i;
  expect(silo("env", "refused").exitCode).toBe(0);

  edit();
  expect(silo("down").exitCode).toBe(1);
  const refused = silo("status").text;
  expect(refused).toContain("PATH_CHANGED");
  expect(refused).toContain("State: reserved");
  expect(refused).not.toMatch(advisesDown);
  const pasted = refused.match(/Remove these files: (.+)\n/)?.[1];
  expect(Bun.spawnSync(["sh", "-c", `rm ${pasted}`]).exitCode).toBe(0);
  expect(silo("env").exitCode).toBe(0);
  const solved = silo("status").text;
  expect(solved).not.toContain("PATH_CHANGED");
  expect(solved).toContain("State: reserved");

  // A refusal that silo 1.4.5 stored: down is advised once it can work, and never with the old text.
  const { projectId } = JSON.parse(silo("status", "--json").text).project;
  const db = new Database(storeFile);
  try {
    db.query("UPDATE allocations SET phase = 'cleanup-required', problem = ? WHERE project_id = ?")
      .run(`PATH_CHANGED: snapshot no longer matches its receipt: ${path.join(realpathSync(root), ".localnet.env")}. Claims retained; inspect the replacement's owner.`, projectId);
  } finally { db.close(); }
  const stored = silo("status").text;
  expect(stored).not.toContain("PATH_CHANGED");
  expect(stored).toContain("Run down to reconcile.");
  edit();
  const both = silo("status").text;
  expect(both).toContain("Remove these files:");
  expect(both).not.toContain("no longer matches");
  expect(both).not.toMatch(advisesDown);
  for (const file of [".localnet.env", ".silo.lock"]) rmSync(path.join(root, file));
  expect(silo("down").exitCode).toBe(0);
  expect(silo("status").text).toContain("State: stopped");
  expect(silo("down", "--clean").exitCode).toBe(0);
}, 30_000);

test("issue #111: missing generated files, nested output folders, edited files, and 1.4.x release steps work end-to-end", () => {
  const storeFile = path.join(account, ".silo/leases.sqlite");
  const env = cleanLocalEnv(bin, account);
  const invoke = (cwd: string, ...args: string[]) =>
    Bun.spawnSync([process.execPath, path.join(base, "cli.js"), ...args, "--json"], {
      cwd, env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });

  // 1. Deleted files & nested output folder (`build/.localnet.env`) + `.localnet/kubeconfig`
  const nested = path.join(base, "nested-111");
  mkdirSync(nested);
  writeFileSync(path.join(nested, "silo.toml"), 'version = 1\noutput = "build/.localnet.env"\n[ports]\nTILT_PORT = "random"\n[k3d]\nenabled = true\nkubeconfigPath = ".localnet/kubeconfig"\n');
  expect(invoke(nested, "env", "nested-111").exitCode).toBe(0);

  // Simulate `git clean -fdx` removing build/, .localnet/, and .silo.lock
  rmSync(path.join(nested, "build"), { recursive: true });
  rmSync(path.join(nested, ".localnet"), { recursive: true });
  rmSync(path.join(nested, ".silo.lock"));

  const envNested = invoke(nested, "env");
  expect(envNested.exitCode, envNested.stderr.toString()).toBe(0);
  expect(JSON.parse(envNested.stdout.toString()).changed).toBe(true);
  expect(existsSync(path.join(nested, "build/.localnet.env"))).toBe(true);
  expect(existsSync(path.join(nested, ".silo.lock"))).toBe(true);

  // Delete again and run env --force -> succeeds and bumps generation
  rmSync(path.join(nested, "build"), { recursive: true });
  rmSync(path.join(nested, ".silo.lock"));
  const forceNested = invoke(nested, "env", "--force");
  expect(forceNested.exitCode, forceNested.stderr.toString()).toBe(0);
  expect(JSON.parse(forceNested.stdout.toString()).project.generation).toBe(2);

  // Delete again and run repeated down (reports changed: true)
  rmSync(path.join(nested, "build"), { recursive: true });
  rmSync(path.join(nested, ".localnet"), { recursive: true });
  rmSync(path.join(nested, ".silo.lock"));
  const down1 = invoke(nested, "down");
  expect(down1.exitCode, down1.stderr.toString()).toBe(0);
  rmSync(path.join(nested, "build"), { recursive: true });
  rmSync(path.join(nested, ".silo.lock"));
  const down2 = invoke(nested, "down");
  expect(down2.exitCode, down2.stderr.toString()).toBe(0);
  expect(JSON.parse(down2.stdout.toString()).changed).toBe(true);

  // Delete again + st_dev change -> down --clean succeeds without recreating build/ or .localnet/
  const nestedId = JSON.parse(down2.stdout.toString()).project.projectId as string;
  const nestedDev = String(statSync(nested, { bigint: true }).dev);
  rmSync(path.join(nested, "build"), { recursive: true });
  rmSync(path.join(nested, ".silo.lock"));
  shiftStoreDevices(storeFile, nestedDev, String(BigInt(nestedDev) + 141n), [nestedId]);
  const cleanNested = invoke(nested, "down", "--clean");
  expect(cleanNested.exitCode, cleanNested.stderr.toString()).toBe(0);
  expect(JSON.parse(cleanNested.stdout.toString()).project).toBeNull();
  expect(existsSync(path.join(nested, "build"))).toBe(false);

  // 2. Edited .localnet.env -> refuses without data loss -> rm -> env & down --clean succeed
  const edited = path.join(base, "edited-111");
  mkdirSync(edited);
  writeFileSync(path.join(edited, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  expect(invoke(edited, "env", "edited-111").exitCode).toBe(0);
  const envFile = path.join(edited, ".localnet.env");
  writeFileSync(envFile, readFileSync(envFile, "utf8") + "MY_FLAG=1\n");
  const editRes = invoke(edited, "env");
  expect(editRes.exitCode).toBe(1);
  const editErr = JSON.parse(editRes.stdout.toString());
  expect(editErr.code).toBe("PATH_CHANGED");
  expect(editErr.message).not.toMatch(/\b(receipt|unreceipted|claims)\b/i);
  expect(readFileSync(envFile, "utf8")).toContain("MY_FLAG=1");
  rmSync(envFile);
  expect(invoke(edited, "env").exitCode).toBe(0);
  expect(invoke(edited, "down", "--clean").exitCode).toBe(0);

  // 3. 1.4.x record (no rootBirthtimeNs) with all files deleted + recorded Docker resource removed -> follow printed steps word-for-word
  const leg = path.join(base, "legacy-111");
  mkdirSync(leg);
  writeFileSync(path.join(leg, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const legAlloc = invoke(leg, "env", "legacy-111");
  expect(legAlloc.exitCode).toBe(0);
  const legId = JSON.parse(legAlloc.stdout.toString()).project.projectId as string;
  const legDev = String(statSync(leg, { bigint: true }).dev);
  const dbLeg = new Database(storeFile);
  try {
    const row = dbLeg.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(legId)!;
    const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
    delete parsed.rootBirthtimeNs;
    dbLeg.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), legId);
    const cid = "b".repeat(64);
    const createdAt = "2026-01-01T00:00:00Z";
    const res = { kind: "container", source: "compose", name: "legacy-111-web", id: cid, createdAt, labels: { "io.silo.project": legId }, anonymousVolumes: [] };
    const receiptKey = JSON.stringify(["container", cid, createdAt]);
    dbLeg.query("INSERT INTO resources (project_id, generation, kind, name, id, created_at, receipt_key, receipt, deleted) VALUES (?, 1, 'container', 'legacy-111-web', ?, ?, ?, ?, 0)")
      .run(legId, cid, createdAt, receiptKey, JSON.stringify(res));
    // Also record a granted workload launch with a durable completion fact not yet folded by down
    const launch = { id: "launch-leg-1", kind: "tilt-up", command: ["tilt", "up"], effect: "workload", phase: "granted", supervisorPid: 999981, supervisorIdentity: "dead", leaderPid: 999982, groupId: 999982, exitCode: null, terminal: false, reconciled: false };
    const completion = { projectId: legId, generation: 1, launchId: launch.id, leaderPid: 999982, groupId: 999982, started: true, exitCode: 0, completedAt: createdAt };
    const delLaunch = { id: "launch-leg-del", kind: "docker-rm", command: ["docker", "rm", "-f", cid], effect: "delete", deletionTarget: { kind: "container", id: cid }, phase: "granted", supervisorPid: 999983, supervisorIdentity: "dead", leaderPid: 999984, groupId: 999984, exitCode: null, terminal: false, reconciled: false };
    dbLeg.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)").run(legId, launch.id, JSON.stringify(launch));
    dbLeg.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, 1, ?, ?)").run(legId, launch.id, JSON.stringify(completion));
    dbLeg.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)").run(legId, delLaunch.id, JSON.stringify(delLaunch));
  } finally { dbLeg.close(); }
  rmSync(path.join(leg, ".localnet.env"));
  rmSync(path.join(leg, ".silo.lock"));
  shiftStoreDevices(storeFile, legDev, String(BigInt(legDev) + 142n), [legId]);

  const legStatus = invoke(leg, "status");
  expect(legStatus.exitCode).toBe(1);
  const legErr = JSON.parse(legStatus.stdout.toString());
  expect(legErr.code).toBe("ROOT_CONFLICT");
  expect(legErr.message).toContain(`silo release ${legId}`);
  expect(legErr.message).toContain("silo env");
  expect(legErr.message).not.toContain("any default kubeconfig in ~/.kube");
  expect(legErr.message).not.toContain("Only if the original directory was permanently deleted");

  // Follow the printed steps word-for-word (using plain `silo env` with no name argument!)
  const legAside = `${leg}.aside`;
  renameSync(leg, legAside);
  const legRel = invoke(base, "release", legId);
  expect(legRel.exitCode, `${legRel.stdout.toString()}\n${legRel.stderr.toString()}`).toBe(0);
  renameSync(legAside, leg);
  const legEnv = invoke(leg, "env");
  expect(legEnv.exitCode, legEnv.stderr.toString()).toBe(0);
  expect(invoke(leg, "down", "--clean").exitCode).toBe(0);

  // 4. B4: release names live recorded Docker resources by kind/name (id) and captures unrecorded Compose container without realpathSync ENOENT on moved folder
  const b4 = path.join(base, "b4-live-release");
  mkdirSync(b4);
  const b4Canonical = realpathSync(b4);
  writeFileSync(path.join(b4, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const b4Alloc = invoke(b4, "env", "b4-live");
  expect(b4Alloc.exitCode).toBe(0);
  const b4Proj = JSON.parse(b4Alloc.stdout.toString()).project;
  const b4Id = b4Proj.projectId as string;
  const b4Compose = b4Proj.allocation.state.identity.composeName as string;
  const b4CName = `${b4Proj.allocation.state.identity.containerPrefix as string}web`;
  const b4Cid = "d".repeat(64);
  const dbB4 = new Database(storeFile);
  try {
    const createdAt = "2026-01-01T00:00:00Z";
    const launch = { id: "l-b4-compose", kind: "tilt-up", command: ["tilt", "up"], effect: "workload", phase: "granted", supervisorPid: 999931, supervisorIdentity: "dead", leaderPid: 999932, groupId: 999932, exitCode: null, terminal: false, reconciled: false };
    const completion = { projectId: b4Id, generation: 1, launchId: launch.id, leaderPid: 999932, groupId: 999932, started: true, exitCode: 0, completedAt: createdAt };
    dbB4.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)").run(b4Id, launch.id, JSON.stringify(launch));
    dbB4.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, 1, ?, ?)").run(b4Id, launch.id, JSON.stringify(completion));
  } finally { dbB4.close(); }

  const b4Bin = path.join(base, "bin-b4");
  mkdirSync(b4Bin, { recursive: true });
  writeFileSync(path.join(b4Bin, "docker"), `#!/bin/sh
case "$*" in
  'context inspect --format {{.Endpoints.docker.Host}}') echo unix:///private-fixture.sock ;;
  'info --format {{json .}}') echo '{"ID":"fixture-engine","OSType":"linux"}' ;;
  'network ls --no-trunc --format {{json .}}') echo '{"ID":"bridge-id","Name":"bridge"}' ;;
  'network inspect bridge-id') echo '[{"Id":"bridge-id","Name":"bridge"}]' ;;
  'container ls -a --no-trunc --format {{json .}}') echo '{"ID":"${b4Cid}","Names":"${b4CName}"}' ;;
  'container inspect ${b4Cid}') echo '[{"Id":"${b4Cid}","Name":"/${b4CName}","Created":"2026-01-01T00:00:00Z","Config":{"Labels":{"com.docker.compose.project":"${b4Compose}","com.docker.compose.project.working_dir":"${b4Canonical}"}},"HostConfig":{"VolumesFrom":[]},"Mounts":[],"State":{"Running":false},"NetworkSettings":{"Ports":{}}}]' ;;
  'volume ls --format {{json .}}'|'container ls -a --no-trunc --filter '*|'network ls -a --no-trunc --filter '*|'network ls --no-trunc --filter '*|'volume ls --filter '*) ;;
  *) echo "Unexpected docker: $*" >&2; exit 1 ;;
esac
`, { mode: 0o755 });
  renameSync(b4, `${b4}.aside`);
  const b4Live = Bun.spawnSync([process.execPath, path.join(base, "cli.js"), "release", b4Id, "--json"], {
    cwd: base, env: cleanLocalEnv(b4Bin, account), stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });
  expect(b4Live.exitCode).toBe(1);
  const b4Err = JSON.parse(b4Live.stdout.toString());
  expect(b4Err.code).toBe("CLEANUP_REQUIRED");
  expect(b4Err.message).toContain(`container/${b4CName} (${b4Cid})`);
  // Once container is removed from Docker, release succeeds
  expect(invoke(base, "release", b4Id).exitCode).toBe(0);

  // 5. B3: 1.4.x record (no rootBirthtimeNs) runs `silo up`; while Tilt runs, generated files are deleted; executor STILL records completion fact
  const b3 = path.join(base, "b3-executor-145");
  mkdirSync(b3);
  writeFileSync(path.join(b3, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const b3Alloc = invoke(b3, "env", "b3-exec");
  expect(b3Alloc.exitCode).toBe(0);
  const b3Id = JSON.parse(b3Alloc.stdout.toString()).project.projectId as string;
  const dbB3 = new Database(storeFile);
  try {
    const row = dbB3.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(b3Id)!;
    const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
    delete parsed.rootBirthtimeNs;
    dbB3.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), b3Id);
  } finally { dbB3.close(); }
  const b3Bin = path.join(base, "bin-b3");
  mkdirSync(b3Bin, { recursive: true });
  writeFileSync(path.join(b3Bin, "docker"), readFileSync(path.join(bin, "docker")), { mode: 0o755 });
  // Fake tilt waits until silo up finishes its startup refresh, then deletes .localnet.env and .silo.lock (simulating `git clean -fdx` while Tilt runs) and exits 0
  writeFileSync(path.join(b3Bin, "tilt"), '#!/bin/sh\nfor _ in $(seq 1 200); do grep -q tiltPid .silo.lock 2>/dev/null && break; sleep 0.01; done\nrm -f .localnet.env .silo.lock\nexit 0\n', { mode: 0o755 });
  Bun.spawnSync([process.execPath, path.join(base, "cli.js"), "up", "--json"], {
    cwd: b3, env: cleanLocalEnv(b3Bin, account), stdout: "pipe", stderr: "pipe", timeout: 15_000,
  });
  const dbB3After = new Database(storeFile, { readonly: true });
  try {
    const completions = dbB3After.query<{ count: number }, [string]>("SELECT count(*) AS count FROM completions WHERE project_id = ?").get(b3Id)!.count;
    expect(completions).toBeGreaterThanOrEqual(1);
  } finally { dbB3After.close(); }
  // Now move aside and `silo release` succeeds (not permanently locked!)
  renameSync(b3, `${b3}.aside`);
  expect(invoke(base, "release", b3Id).exitCode).toBe(0);
  renameSync(`${b3}.aside`, b3);
  const b3EnvAfter = invoke(b3, "env");
  expect(b3EnvAfter.exitCode, `${b3EnvAfter.stdout.toString()}\n${b3EnvAfter.stderr.toString()}`).toBe(0);
  expect(invoke(b3, "down", "--clean").exitCode).toBe(0);

  // 6. Word-for-word `silo release` follow-through for every release-offering state-table cell (Rows 4, 12, 13, 15/16 with external file)
  const followReleaseSteps = (dir: string, message: string, id: string, expectFiles: string[]) => {
    const match = message.match(/save any edits you want to keep and remove ('.+?') then (?:move |run silo release )/);
    if (expectFiles.length === 0) {
      expect(match).toBeNull();
    } else {
      expect(match).not.toBeNull();
      expect(match![1]!.split(" ").sort()).toEqual(expectFiles.map(file => `'${file}'`).sort());
      expect(Bun.spawnSync(["sh", "-c", `rm ${match![1]}`]).exitCode).toBe(0);
    }
    expect(message).toContain(`run silo release ${id} from another directory`);
    const aside = `${dir}.aside`;
    renameSync(dir, aside);
    const rel = invoke(base, "release", id);
    expect(rel.exitCode, `${rel.stdout.toString()}\n${rel.stderr.toString()}`).toBe(0);
    renameSync(aside, dir);
    const envAfter = invoke(dir, "env");
    expect(envAfter.exitCode, `${envAfter.stdout.toString()}\n${envAfter.stderr.toString()}`).toBe(0);
    expect(invoke(dir, "down", "--clean").exitCode).toBe(0);
  };

  // Row 4: all in-root files edited + changed st_dev -> names both files before move-aside -> release -> env succeeds
  const row4 = path.join(base, "rel-row4");
  mkdirSync(row4);
  writeFileSync(path.join(row4, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const row4Id = JSON.parse(invoke(row4, "env", "rel-row4").stdout.toString()).project.projectId as string;
  writeFileSync(path.join(row4, ".localnet.env"), "EDITED=1\n");
  writeFileSync(path.join(row4, ".silo.lock"), `${readFileSync(path.join(row4, ".silo.lock"), "utf8")} `);
  const row4Dev = String(statSync(row4, { bigint: true }).dev);
  shiftStoreDevices(storeFile, row4Dev, String(BigInt(row4Dev) + 151n), [row4Id]);
  const row4Err = JSON.parse(invoke(row4, "env").stdout.toString());
  expect(row4Err.code).toBe("ROOT_CONFLICT");
  followReleaseSteps(row4, row4Err.message, row4Id, [path.join(realpathSync(row4), ".localnet.env"), path.join(realpathSync(row4), ".silo.lock")]);

  // Row 13: replaced directory (new inode) with copied files -> names copied files before move-aside -> release -> env succeeds
  const row13 = path.join(base, "rel-row13");
  mkdirSync(row13);
  writeFileSync(path.join(row13, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n');
  const row13Id = JSON.parse(invoke(row13, "env", "rel-row13").stdout.toString()).project.projectId as string;
  const row13Hold = path.join(base, "rel-row13-orig-inode");
  renameSync(row13, row13Hold);
  mkdirSync(row13);
  writeFileSync(path.join(row13, "silo.toml"), readFileSync(path.join(row13Hold, "silo.toml")));
  writeFileSync(path.join(row13, ".localnet.env"), readFileSync(path.join(row13Hold, ".localnet.env")));
  const row13Err = JSON.parse(invoke(row13, "env").stdout.toString());
  expect(row13Err.code).toBe("ROOT_CONFLICT");
  followReleaseSteps(row13, row13Err.message, row13Id, [path.join(realpathSync(row13), ".localnet.env")]);

  // Row 15/16: 1.4.x record with all in-root files deleted + external ~/.kube/<cluster> still on disk -> names external file -> release -> env succeeds
  const row16 = path.join(base, "rel-row16");
  mkdirSync(row16);
  writeFileSync(path.join(row16, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n[k3d]\nenabled = true\n');
  const row16Alloc = JSON.parse(invoke(row16, "env", "rel-row16").stdout.toString());
  const row16Id = row16Alloc.project.projectId as string;
  const row16Kube = row16Alloc.project.files.find((f: { role: string }) => f.role === "kubeconfig").target.path as string;
  writeFileSync(row16Kube, "apiVersion: v1\n");
  const db16 = new Database(storeFile);
  try {
    const row = db16.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(row16Id)!;
    const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
    delete parsed.rootBirthtimeNs;
    db16.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), row16Id);
  } finally { db16.close(); }
  rmSync(path.join(row16, ".localnet.env"));
  rmSync(path.join(row16, ".silo.lock"));
  const row16Dev = String(statSync(row16, { bigint: true }).dev);
  shiftStoreDevices(storeFile, row16Dev, String(BigInt(row16Dev) + 152n), [row16Id]);
  const row16Err = JSON.parse(invoke(row16, "env").stdout.toString());
  expect(row16Err.code).toBe("ROOT_CONFLICT");
  followReleaseSteps(row16, row16Err.message, row16Id, [row16Kube]);

  // Row 19 (B6): deleted file on separate-volume external target (~/.kube) -> refuses, keeps the project, and offers neither removal nor release
  const row19 = path.join(base, "rel-row19");
  mkdirSync(row19);
  writeFileSync(path.join(row19, "silo.toml"), 'version = 1\n[ports]\nTILT_PORT = "random"\n[k3d]\nenabled = true\n');
  const row19Alloc = JSON.parse(invoke(row19, "env", "rel-row19").stdout.toString());
  const row19Id = row19Alloc.project.projectId as string;
  const db19 = new Database(storeFile);
  try {
    const f = db19.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'kubeconfig'").get(row19Id)!;
    const r = JSON.parse(f.receipt) as { target: { parentDevice: string; parentInode: string; key: string; path: string }; published: unknown };
    const oldKey = r.target.key;
    const fakeExtDev = String(statSync(row19, { bigint: true }).dev + 987n);
    r.target.parentDevice = fakeExtDev;
    r.target.key = `${fakeExtDev}/${r.target.parentInode}/${path.basename(r.target.path).toLowerCase()}`;
    r.published = { identity: `${fakeExtDev}/999999`, hash: "0".repeat(64), generation: 1 };
    db19.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'kubeconfig'").run(JSON.stringify(r), row19Id);
    db19.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND project_id = ? AND resource = ?").run(r.target.key, row19Id, oldKey);
  } finally { db19.close(); }
  const row19Err = JSON.parse(invoke(row19, "down", "--clean").stdout.toString());
  expect(row19Err.code).toBe("PATH_CHANGED");
  expect(row19Err.message).toContain("cannot tell a deleted file from a missing disk");
  expect(row19Err.message).not.toMatch(/\bremove\b|silo release/i);
  expect(JSON.parse(invoke(row19, "status").stdout.toString()).project.projectId).toBe(row19Id);
}, 60_000);
