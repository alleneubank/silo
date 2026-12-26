import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProjectOperation, processAbsent } from "../core/lease_store";
import { withTimeout } from "../utils/timeout";
import { Database } from "bun:sqlite";
import { startOwnedCommand } from "../core/owned_command";
import { privateAccount } from "../core/fixtures/private_account";
import { FileReceiptSchema, resourceReceiptKey, type FileReceipt } from "../core/lease_types";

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

/** An exported project in a Git worktree that ignores its generated files: build/.localnet.env, .silo.lock and .localnet/. */
const exportedProject = (name: string) => {
  const root = path.join(realpathSync(base), name);
  const storeFile = path.join(account, ".silo/leases.sqlite");
  const envFile = path.join(root, "build/.localnet.env");
  const silo = (...args: string[]) => {
    const { exitCode, stdout } = Bun.spawnSync([process.execPath, path.join(base, "cli.js"), ...args, "--json"], {
      cwd: root, env: cleanLocalEnv(bin, account), stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    return { exitCode, result: JSON.parse(stdout.toString()) };
  };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
  mkdirSync(root);
  writeFileSync(path.join(root, "silo.toml"), 'version = 1\noutput = "build/.localnet.env"\n[ports]\nTILT_PORT = "random"\n[k3d]\nenabled = true\nkubeconfigPath = ".localnet/kubeconfig"\n');
  writeFileSync(path.join(root, ".gitignore"), "build/\n.localnet/\n.silo.lock\n");
  git("init", "--quiet");
  git("add", ".");
  const { exitCode, result } = silo("env", name);
  expect(exitCode).toBe(0);
  const id = result.project.projectId as string;
  const device = String(statSync(root, { bigint: true }).dev);
  const editRecord = (role: "env" | "lock", edit: (receipt: FileReceipt) => FileReceipt) => {
    const db = new Database(storeFile);
    try {
      const row = db.query<{ receipt: string }, [string, string]>("SELECT receipt FROM files WHERE project_id = ? AND role = ?").get(id, role)!;
      const before = FileReceiptSchema.parse(JSON.parse(row.receipt));
      const after = edit(before);
      db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = ?").run(JSON.stringify(after), id, role);
      db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(after.target.key, before.target.key, id);
    } finally { db.close(); }
  };
  const setBirthTime = (birth: string | undefined) => {
    const db = new Database(storeFile);
    try {
      const row = db.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(id)!;
      db.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify({ ...JSON.parse(row.snapshot), rootBirthtimeNs: birth }), id);
    } finally { db.close(); }
  };
  return {
    root, id, envFile, silo, editRecord, setBirthTime,
    ports: result.project.allocation.state.ports as Record<string, number>,
    gitClean: () => git("clean", "-fdxq"),
    /** The project's disk had another number when silo last wrote the store. */
    renumberDisk: () => shiftStoreDevices(storeFile, device, String(BigInt(device) + 160n), [id]),
    /** The env file was written on a disk with this number. */
    recordEnvOnDisk: (disk: string) => editRecord("env", receipt => ({
      ...receipt,
      target: { ...receipt.target, parentDevice: disk, key: receipt.target.key.replace(/^\d+/, disk) },
      published: receipt.published && { ...receipt.published, identity: receipt.published.identity.replace(/^\d+/, disk) },
    })),
    device,
  };
};
type ExportedProject = ReturnType<typeof exportedProject>;

const deletions: [string, (project: ExportedProject) => void][] = [
  ["the generated files", ({ root, envFile }) => { rmSync(envFile); rmSync(path.join(root, ".silo.lock")); }],
  ["the output folder", ({ root }) => rmSync(path.join(root, "build"), { recursive: true })],
  ["everything Git ignores", ({ gitClean }) => gitClean()],
  ["everything Git ignores and a new disk number", ({ gitClean, renumberDisk }) => { gitClean(); renumberDisk(); }],
  ["everything Git ignores in a project recorded by silo 1.4.5", ({ gitClean, setBirthTime }) => { gitClean(); setBirthTime(undefined); }],
  ["everything Git ignores after an interrupted down --clean", ({ gitClean, editRecord }) => {
    editRecord("env", receipt => ({ ...receipt, published: null }));
    editRecord("lock", receipt => ({ ...receipt, pending: { action: "delete" } }));
    gitClean();
  }],
];
for (const [index, [deleted, remove]] of deletions.entries()) {
  test(`issue #111: silo env and down --clean both work after deleting ${deleted}`, () => {
    const kept = exportedProject(`deleted-env-${index}`);
    const retired = exportedProject(`deleted-clean-${index}`);
    remove(kept);
    remove(retired);
    const env = kept.silo("env");
    const clean = retired.silo("down", "--clean");
    expect({ env: env.exitCode, clean: clean.exitCode }).toEqual({ env: 0, clean: 0 });

    expect(env.result.project.projectId).toBe(kept.id);
    expect(env.result.project.allocation.state.ports).toEqual(kept.ports);
    expect(readFileSync(kept.envFile, "utf8")).toContain(`TILT_PORT=${kept.ports.TILT_PORT}`);
    expect(existsSync(path.join(kept.root, ".silo.lock"))).toBe(true);
    expect(kept.silo("down", "--clean").exitCode).toBe(0);
    expect(retired.silo("status").result.project).toBeNull();
    expect(existsSync(retired.envFile)).toBe(false);
  }, 30_000);
}

const setAside = ({ root }: ExportedProject) => {
  renameSync(path.join(root, "build"), path.join(root, "aside"));
  return () => { rmSync(path.join(root, "build"), { recursive: true }); renameSync(path.join(root, "aside"), path.join(root, "build")); };
};
/** Each entry prepares the refusal and returns the step that ends it. */
const refusals: [string, (project: ExportedProject) => () => void][] = [
  ["an edited file", ({ envFile }) => {
    const original = readFileSync(envFile);
    appendFileSync(envFile, "MINE=1\n");
    return () => writeFileSync(envFile, original);
  }],
  ["a link in place of the output folder", project => {
    const putBack = setAside(project);
    mkdirSync(path.join(project.root, "elsewhere"));
    symlinkSync("elsewhere", path.join(project.root, "build"));
    return () => { unlinkSync(path.join(project.root, "build")); mkdirSync(path.join(project.root, "build")); putBack(); };
  }],
  ["the empty mount folder of a detached disk", project => {
    const attach = setAside(project);
    mkdirSync(path.join(project.root, "build"));
    project.recordEnvOnDisk(String(BigInt(project.device) + 161n));
    return attach;
  }],
  ["the empty mount folder of a detached disk whose number the project's disk now has", project => {
    const attach = setAside(project);
    mkdirSync(path.join(project.root, "build"));
    project.renumberDisk();
    project.recordEnvOnDisk(project.device);
    return attach;
  }],
  ["another disk's folder with the same path and numbers", project => {
    const files = [project.envFile, path.join(project.root, ".silo.lock")];
    project.setBirthTime("1");
    for (const file of files) renameSync(file, `${file}.aside`);
    return () => { for (const file of files) renameSync(`${file}.aside`, file); };
  }],
];
for (const [index, [obstacle, arrange]] of refusals.entries()) {
  test(`issue #111: ${obstacle} is not taken for a deleted file`, () => {
    const project = exportedProject(`refused-${index}`);
    const contents = () => readdirSync(project.root, { recursive: true }).map(String).filter(file => !file.startsWith(".git/")).sort()
      .map(file => [file, statSync(path.join(project.root, file)).isFile() ? readFileSync(path.join(project.root, file), "utf8") : null]);
    const resolve = arrange(project);
    const before = contents();
    expect({ env: project.silo("env").exitCode, retry: project.silo("env").exitCode, clean: project.silo("down", "--clean").exitCode }).toEqual({ env: 1, retry: 1, clean: 1 });
    expect(contents()).toEqual(before);
    expect(project.silo("status").result.project.projectId).toBe(project.id);

    resolve();
    expect(project.silo("env").exitCode).toBe(0);
    expect(project.silo("down", "--clean").exitCode).toBe(0);
  }, 30_000);
}
