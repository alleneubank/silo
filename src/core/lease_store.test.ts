import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { ProjectOperation, digest, processAbsent } from "./lease_store";
import { SlotQueue } from "./slot_store";
import { prepareFileTarget } from "./file_target";
import { ENV_FILE_MARK, markKubeconfig } from "./generated_file";
import { appendGithubEnv, writeEnvAndLockfile } from "./env";
import { runOwnedCommand, startOwnedCommand, stopOwnedCommand } from "./owned_command";
import type { Allocation, Claim, Launch } from "./lease_types";
import { ObservedBackendReceiptSchema, resourceReceiptKey } from "./lease_types";
import { createListenerProbe } from "./socket_listeners";
import { storeAsRelease14 } from "./fixtures/release_1_4";
import { connectedUdp } from "./fixtures/connected_udp";

let base: string;
let storePath: string;
let legacyInputs: { accountHome: string; home: string; registryDir: undefined };

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "silo-leases-"));
  storePath = path.join(base, "store", "leases.sqlite");
  legacyInputs = { accountHome: path.join(base, "account"), home: path.join(base, "home"), registryDir: undefined };
});
afterEach(() => rmSync(base, { recursive: true }));

const project = (name: string): string => {
  const root = path.join(base, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nAPP_PORT = 3000\n');
  return root;
};

const allocation = (root: string, name: string, port = 3000): Allocation => ({
  state: {
    name, ports: { APP_PORT: port }, createdAt: "2026-01-01T00:00:00Z", k3dClusterCreated: false,
    identity: { name, prefix: "localnet", composeName: `localnet-${name}`, dockerNetwork: `localnet-${name}`, volumePrefix: `localnet-${name}`, containerPrefix: `localnet-${name}-`, hosts: { APP_HOST: `${name}.localhost` } },
  },
  configPath: path.join(root, "silo.toml"), configSource: 'version = 1\n[ports]\nAPP_PORT = 3000\n', fingerprint: "fixture",
  urls: {}, k3dArgs: [], hostOrder: ["APP_HOST"], portOrder: ["APP_PORT"], urlOrder: [], engine: null,
});
const generated = (text: string): string => `${ENV_FILE_MARK}\n${text}`;
const kubeconfig = markKubeconfig("apiVersion: v1\nkind: Config\n");
const targets = (root: string) => [
  { role: "env" as const, target: prepareFileTarget(root, ".localnet.env", "env") },
  { role: "lock" as const, target: prepareFileTarget(root, ".silo.lock", "lock") },
  { role: "config" as const, target: prepareFileTarget(root, "silo.toml", "config") },
];
const open = (root: string, recover = false) => ProjectOperation.open(root, { storePath, legacyInputs, recover, listenerProbe: async () => true });
const retire = async (owner: ProjectOperation) => owner.retire(await owner.prepareRetirement());
const claims = (name: string, port: number): Claim[] => [
  { domain: "instance-name", resource: name }, { domain: "host-port", resource: String(port) },
];

const cacheOwner = async () => {
  const root = project("cache"); const owner = await open(root);
  const snapshot = allocation(root, "cache");
  snapshot.state.identity.k3dClusterName = "receipt-cache";
  snapshot.engine = { endpoint: "unix:///var/run/docker.sock", id: "fixture-engine" };
  await owner.allocate(snapshot, [...claims("cache", 3000), { domain: "volume", resource: "k3d-receipt-cache-images" }], targets(root));
  return owner;
};
const grant = (launch: Extract<Launch, { phase: "planned" }>): Extract<Launch, { phase: "granted" }> => ({
  ...launch, phase: "granted", supervisorPid: 2147483000, leaderPid: 2147483001, groupId: 2147483001, supervisorIdentity: "fixture-executor",
});
/** The store boundary receives durable executor facts; no Docker behavior is simulated here. */
const cacheCreation = (owner: ProjectOperation, outcome: { started: boolean; exitCode: number } | null = { started: true, exitCode: 0 }) => {
  const planned = owner.planImageCacheCreation();
  const granted = grant(planned); owner.checkpointLaunch(granted);
  const launch = { ...granted, phase: "exited" as const, started: outcome?.started ?? true, exitCode: outcome?.exitCode ?? 0 };
  owner.checkpointLaunch(launch);
  if (outcome) {
    const db = new Database(storePath);
    try {
      db.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(owner.projectId, owner.generation, launch.id,
        JSON.stringify({ projectId: owner.projectId, generation: owner.generation, launchId: launch.id, leaderPid: launch.leaderPid, groupId: launch.groupId, ...outcome, completedAt: "2026-11-09T00:00:00Z" }));
    } finally { db.close(); }
  }
  const observed = ObservedBackendReceiptSchema.parse({ source: "k3d", kind: "volume", authority: "observed", name: planned.cacheCreation!.name, id: planned.cacheCreation!.name,
    createdAt: "2026-11-09T00:00:00Z", labels: { "io.silo.project": owner.projectId, "io.silo.generation": String(owner.generation),
      "k3d.cluster": "receipt-cache", "io.silo.creation": planned.cacheCreation!.token } });
  return { launch, observed };
};

describe("image-cache receipt authority", () => {
  test("a later operation cannot promote a successful create left without a creation receipt", async () => {
    const owner = await cacheOwner(); const created = cacheCreation(owner); const root = owner.root;
    owner.finish();
    const recovery = await open(root);
    try {
      expect(() => recovery.recordImageCacheCreation(created.launch.id, created.observed)).toThrow("CLEANUP_REQUIRED");
      expect(recovery.resources()).toEqual([]);
      recovery.recordResources([created.observed]);
      expect(() => recovery.authorizeImageCacheDeletion(resourceReceiptKey(created.observed))).toThrow("CLEANUP_REQUIRED");
      expect(recovery.resources()).toEqual([created.observed]);
    } finally { recovery.finish(); }
  });

  test.each([null, { started: false, exitCode: 0 }, { started: true, exitCode: 17 }])("a create without successful durable execution has no deletion authority: %j", async outcome => {
    const owner = await cacheOwner();
    try {
      const { launch, observed } = cacheCreation(owner, outcome);
      expect(() => owner.recordImageCacheCreation(launch.id, observed)).toThrow("CLEANUP_REQUIRED");
      expect(owner.resources()).toEqual([]);
      expect(() => owner.authorizeImageCacheDeletion(resourceReceiptKey(observed))).toThrow("CLEANUP_REQUIRED");
    } finally { owner.finish(); }
  });

  test.each(["io.silo.project", "io.silo.generation", "k3d.cluster", "io.silo.creation"])("a creation result with different %s never becomes owned", async label => {
    const owner = await cacheOwner();
    try {
      const { launch, observed } = cacheCreation(owner);
      observed.labels[label] = "different";
      expect(() => owner.recordImageCacheCreation(launch.id, observed)).toThrow("CLEANUP_REQUIRED");
      expect(owner.resources()).toEqual([]);
    } finally { owner.finish(); }
  });

  test("missing and audit-only receipts confer no authority, even after successful creation", async () => {
    const owner = await cacheOwner();
    try {
      const { launch, observed } = cacheCreation(owner);
      expect(() => owner.authorizeImageCacheDeletion(resourceReceiptKey(observed))).toThrow("CLEANUP_REQUIRED");
      owner.recordResources([observed]);
      expect(() => owner.authorizeImageCacheDeletion(resourceReceiptKey(observed))).toThrow("CLEANUP_REQUIRED");
      expect(() => owner.recordImageCacheCreation(launch.id, observed)).toThrow("CLEANUP_REQUIRED");
      expect(owner.resources()).toEqual([observed]);
    } finally { owner.finish(); }
  });

  test("generic recapture preserves creation authority but a different-token live replacement refuses", async () => {
    const owner = await cacheOwner();
    try {
      const { launch, observed } = cacheCreation(owner);
      const receipt = owner.recordImageCacheCreation(launch.id, observed);
      owner.recordResources([observed]);
      expect(owner.resources()).toEqual([receipt]);
      const replacement = { ...observed, labels: { ...observed.labels, "io.silo.creation": "00000000-0000-4000-8000-000000000001" } };
      expect(() => owner.recordResources([replacement])).toThrow("CLEANUP_REQUIRED");
      expect(owner.resources()).toEqual([receipt]);
    } finally { owner.finish(); }
  });

  test("same-name/same-CreatedAt caches keep separate token histories and stale absence/targets cannot consume their successor", async () => {
    const owner = await cacheOwner();
    try {
      const first = cacheCreation(owner); const a = owner.recordImageCacheCreation(first.launch.id, first.observed);
      const capability = owner.authorizeImageCacheDeletion(resourceReceiptKey(a));
      const deletion = owner.planImageCacheDeletion(capability);
      owner.checkpointLaunch(grant(deletion)); owner.markLaunchTerminal(deletion.id);
      owner.recordResourceAbsence(a);
      const second = cacheCreation(owner); const b = owner.recordImageCacheCreation(second.launch.id, second.observed);
      expect(a.name).toBe(b.name); expect(a.createdAt).toBe(b.createdAt); expect(a.creationToken).not.toBe(b.creationToken);
      expect(owner.resources(true)).toHaveLength(2); expect(owner.resources(true)).toEqual(expect.arrayContaining([a, b])); expect(owner.resources()).toEqual([b]);
      owner.recordResourceAbsence(a);
      expect(owner.resources()).toEqual([b]);
      expect(() => owner.planImageCacheDeletion(capability)).toThrow("CLEANUP_REQUIRED");
      const current = owner.planImageCacheDeletion(owner.authorizeImageCacheDeletion(resourceReceiptKey(b)));
      expect(current.deletionTarget?.kind).toBe("image-cache");
      owner.recordResourceAbsence(b);
      expect(() => owner.checkpointLaunch(grant(current))).toThrow("CLEANUP_REQUIRED");
      expect(owner.resources()).toEqual([]); expect(owner.resources(true)).toHaveLength(2); expect(owner.resources(true)).toEqual(expect.arrayContaining([a, b]));
      expect(owner.launches().find(l => l.id === deletion.id)?.phase).toBe("resolved");
    } finally { owner.finish(); }
  });

  test.each(["projectId", "generation", "cluster", "engine", "creationToken", "labels"])("grant refuses a receipt changed after planning: %s", async field => {
    const owner = await cacheOwner();
    try {
      const { launch, observed } = cacheCreation(owner); const receipt = owner.recordImageCacheCreation(launch.id, observed);
      const planned = owner.planImageCacheDeletion(owner.authorizeImageCacheDeletion(resourceReceiptKey(receipt)));
      const changed = { ...receipt, [field]: field === "generation" ? 2 : field === "engine" ? { endpoint: "unix:///other.sock", id: "other" } :
        field === "labels" ? {} : field === "creationToken" ? "00000000-0000-4000-8000-000000000001" : "other" };
      const db = new Database(storePath);
      try { db.query("UPDATE resources SET receipt = ? WHERE receipt_key = ?").run(JSON.stringify(changed), resourceReceiptKey(receipt)); }
      finally { db.close(); }
      expect(() => owner.checkpointLaunch(grant(planned))).toThrow("CLEANUP_REQUIRED");
      expect(owner.launches().find(l => l.id === planned.id)?.phase).toBe("planned");
    } finally { owner.finish(); }
  });

  test("compaction retains creation provenance and a closed operation's capability cannot be reused", async () => {
    const owner = await cacheOwner(); let capability;
    try {
      const { launch, observed } = cacheCreation(owner); const receipt = owner.recordImageCacheCreation(launch.id, observed);
      owner.markLaunchTerminal(launch.id); owner.checkpointLaunch({ ...launch, terminal: true, reconciled: true });
      capability = owner.authorizeImageCacheDeletion(resourceReceiptKey(receipt));
      const read = owner.planLaunch({ kind: "read", command: ["true"], effect: "none" });
      owner.markLaunchTerminal(read.id);
      const history = owner.launches(); const resolved = history.find(l => l.id === read.id)!;
      const db = new Database(storePath);
      try {
        // Seed inert history in one transaction; the real planner performs compaction.
        db.transaction(() => {
          const insert = db.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, ?, ?, ?)");
          for (let index = history.length; index < 1024; index++) {
            const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            insert.run(owner.projectId, owner.generation, id, JSON.stringify({ ...resolved, id }));
          }
        })();
      } finally { db.close(); }
      owner.markLaunchTerminal(owner.planLaunch({ kind: "read", command: ["true"], effect: "none" }).id);
      expect(owner.launches().some(l => l.id === launch.id)).toBe(false);
      expect(owner.resources()).toEqual([receipt]);
      expect(owner.planImageCacheDeletion(owner.authorizeImageCacheDeletion(resourceReceiptKey(receipt))).deletionTarget?.kind).toBe("image-cache");
    } finally { owner.finish(); }
    const next = await open(project("cache"));
    try { expect(() => next.planImageCacheDeletion(capability!)).toThrow("CLEANUP_REQUIRED"); }
    finally { next.finish(); }
  });
});

const withCompletionWriter = async (root: string, observe: () => void): Promise<void> => {
  const script = 'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1]); db.exec("PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE"); console.log("locked"); await Bun.stdin.stream().getReader().read(); db.exec("COMMIT"); db.close();';
  const writer = Bun.spawn([process.execPath, "-e", script, storePath], { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true, timeout: 15_000 });
  writeFileSync(path.join(root, "writer.pid"), String(writer.pid));
  const errors = new Response(writer.stderr).text();
  try {
    const ready = await writer.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
    expect(writer.exitCode).toBe(null);
    const started = performance.now();
    observe();
    const elapsedMs = performance.now() - started;
    expect(elapsedMs, "completion observation must return while the writer holds its lock, well before the 5 s store timeout").toBeLessThan(1000);
    expect(writer.exitCode).toBe(null);
    expect(writer.signalCode).toBe(null);
  } finally {
    writer.stdin.end();
    expect({ exitCode: await writer.exited, stderr: await errors }).toEqual({ exitCode: 0, stderr: "" });
  }
};

describe("atomic account leases", () => {
  test("a locked completion observation leaves the active operation usable after the writer releases", async () => {
    const root = project("completion-contention");
    const owner = await open(root);
    const key = { storePath, projectId: owner.projectId, generation: owner.generation, launchId: "00000000-0000-4000-8000-000000000001" };
    try {
      await withCompletionWriter(root, () => {
        expect(() => ProjectOperation.readExecutorCompletion(key)).toThrow();
      });
      expect(owner.current()).toBe(null);
      expect(ProjectOperation.readExecutorCompletion(key)).toBe(null);
      owner.finish();
      expect(ProjectOperation.readExecutorCompletion(key)).toBe(null);
      const next = await open(root);
      try {
        expect(ProjectOperation.readExecutorCompletion(key)).toBe(null);
        expect(next.current()).toBe(null);
      } finally { next.finish(); }
      expect(ProjectOperation.inspect(root, storePath)?.operation).toBe(null);
    } finally { owner.finish(); }
  }, 30_000);

  test("a completion observation yields no fact with two active operations and leaves both usable", async () => {
    const firstRoot = project("completion-first");
    const secondRoot = project("completion-second");
    const first = await open(firstRoot);
    const second = await open(secondRoot);
    const key = { storePath, projectId: first.projectId, generation: first.generation, launchId: "00000000-0000-4000-8000-000000000001" };
    try {
      await withCompletionWriter(firstRoot, () => {
        expect(ProjectOperation.readExecutorCompletion(key)).toBe(null);
      });
      expect(first.current()).toBe(null);
      expect(second.current()).toBe(null);
    } finally {
      try { first.finish(); }
      finally { second.finish(); }
    }
    expect(ProjectOperation.inspect(firstRoot, storePath)?.operation).toBe(null);
    expect(ProjectOperation.inspect(secondRoot, storePath)?.operation).toBe(null);
  }, 30_000);

  test("resolved launch history yields capacity without discarding uncertainty or resource history", async () => {
    const root = project("history-capacity"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "history-capacity"), [...claims("history-capacity", 3000), { domain: "container", resource: "old-parent" }], targets(root));
      const receipt = ObservedBackendReceiptSchema.parse({ kind: "container", source: "compose", name: "old-parent", id: "c".repeat(64), createdAt: "2026-11-06T00:00:00Z", labels: {}, anonymousVolumes: [{ name: "retained-audit", createdAt: "2026-11-06T00:00:00Z", destination: "/data" }] });
      op.recordResources([receipt]); op.recordResourceAbsence(receipt);
      const running = await startOwnedCommand(op, ["/bin/sh", "-c", "exit 17"], { kind: "pending-creation", effect: "create", timeoutMs: 5000 });
      const result = await running.exited;
      op.recordCommandResult(result.launch);
      await stopOwnedCommand(result.launch);
      op.markLaunchTerminal(result.launch.id);
      const unresolved = op.launches().find(l => l.id === result.launch.id)!;
      for (let index = 0; index < 1023; index++) {
        const old = op.planLaunch({ kind: "finished-intent", command: ["true"], effect: "none" });
        op.markLaunchTerminal(old.id);
      }
      const cleanup = op.planLaunch({ kind: "cleanup", command: ["true"], effect: "delete" });
      expect(op.launches()).toEqual(expect.arrayContaining([unresolved, cleanup]));
      expect(op.resources(true)).toEqual([receipt]);
      expect(op.resources()).toEqual([]);
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
    } finally { op.finish(); }
  }, 15_000);

  test("existing-only acquisition never creates a missing store or project", async () => {
    const known = project("known"); const unknown = project("unknown");
    expect(await ProjectOperation.openExisting(known, { storePath, legacyInputs })).toBe(null);
    expect(existsSync(storePath)).toBe(false);
    const owner = await open(known); const projectId = owner.projectId; owner.finish();
    expect(await ProjectOperation.openExisting(unknown, { storePath, legacyInputs })).toBe(null);
    expect(ProjectOperation.inspect(unknown, storePath)).toBe(null);
    const recovered = await ProjectOperation.openExisting(known, { storePath, legacyInputs, recover: true });
    expect(recovered?.projectId).toBe(projectId); recovered?.finish();
  });

  test.each([1, 2])("unsupported proposal store format %s is refused without changing its bytes", async version => {
    const root = project("old-format");
    const op = await open(root); op.finish();
    const db = new Database(storePath);
    db.exec(`PRAGMA user_version = ${version}`); db.close();
    const before = readFileSync(storePath);
    await expect(open(root)).rejects.toThrow("LEASE_STORE_UNAVAILABLE");
    expect(() => ProjectOperation.inspect(root, storePath)).toThrow("LEASE_STORE_UNAVAILABLE");
    expect(readFileSync(storePath)).toEqual(before);
  });

  test.each(["container", "network"])("a fresh %s ID can reuse a proven-absent name while history remains", async kind => {
    const root = project("receipt-cycle"); const op = await open(root);
    const name = "localnet-reusable";
    const first = ObservedBackendReceiptSchema.parse({ kind, source: "compose", name, id: "a".repeat(64), createdAt: "2026-11-06T00:00:00Z", labels: {}, anonymousVolumes: [{ name: "audit-only-mount", createdAt: "2026-11-06T00:00:00Z", destination: "/data" }] });
    const second = ObservedBackendReceiptSchema.parse({ ...first, id: "b".repeat(64), createdAt: "2026-11-06T00:01:00Z" });
    try {
      await op.allocate(allocation(root, "receipt-cycle"), [...claims("receipt-cycle", 3000), { domain: kind, resource: name }], targets(root));
      op.recordResources([first]);
      expect(() => op.recordResources([second])).toThrow("NAME_CONFLICT");
      expect(op.resources()).toEqual([first]);
      op.recordResourceAbsence(first);
      op.recordResources([second]);
      expect(op.resources()).toEqual([second]);
      expect(op.resources(true)).toHaveLength(2);
      expect(op.resources(true)).toEqual(expect.arrayContaining([first, second]));
      expect(ProjectOperation.inspect(root, storePath)?.resources).toEqual(expect.arrayContaining([{ ...first, deleted: true }, { ...second, deleted: false }]));
      expect(() => op.recordResources([first])).toThrow("NAME_CONFLICT");
    } finally { op.finish(); }
  });

  test("terminal exact-target absence reconciles only that ID's completed deletion", async () => {
    const root = project("absent-delete"); const op = await open(root);
    const first = ObservedBackendReceiptSchema.parse({ kind: "network", source: "compose", name: "network-a", id: "a".repeat(64), createdAt: "2026-11-06T00:00:00Z", labels: {} });
    const other = ObservedBackendReceiptSchema.parse({ ...first, name: "network-b", id: "b".repeat(64) });
    assert(first.kind === "network"); assert(other.kind === "network");
    try {
      await op.allocate(allocation(root, "absent-delete"), [...claims("absent-delete", 3000), { domain: "network", resource: "network-", prefix: true }], targets(root));
      op.recordResources([first, other]);
      await expect(runOwnedCommand(op, ["/bin/sh", "-c", "exit 17"], { kind: "exact-delete", effect: "delete", deletionTarget: { kind: first.kind, id: first.id }, timeoutMs: 5000 })).rejects.toThrow("COMMAND_FAILED");
      const failed = op.launches()[0]!;
      op.recordResourceAbsence(first);
      expect(op.launches()[0]?.reconciled).toBe(false);
      op.markLaunchTerminal(failed.id);
      op.recordResourceAbsence(other);
      expect(op.launches()[0]?.reconciled).toBe(false);
      op.recordResourceAbsence(first);
      expect(op.launches()[0]?.reconciled).toBe(true);
      expect(op.resources()).toEqual([]);
    } finally { op.finish(); }
  });

  test("exact-target absence closes a terminal delete with a lost completion without inventing an exit", async () => {
    const root = project("lost-delete-fact"); const op = await open(root);
    const receipt = ObservedBackendReceiptSchema.parse({ kind: "network", source: "compose", name: "network-a", id: "a".repeat(64), createdAt: "2026-11-06T00:00:00Z", labels: {} });
    assert(receipt.kind === "network");
    try {
      await op.allocate(allocation(root, "lost-delete-fact"), [...claims("lost-delete-fact", 3000), { domain: "network", resource: receipt.name }], targets(root));
      op.recordResources([receipt]);
      const deletion = await startOwnedCommand(op, ["/bin/sh", "-c", "exit 17"], { kind: "exact-delete", effect: "delete", deletionTarget: { kind: receipt.kind, id: receipt.id }, timeoutMs: 5000 });
      await deletion.exited;
      const creation = await startOwnedCommand(op, ["/bin/sh", "-c", "exit 0"], { kind: "unknown-create", effect: "create", timeoutMs: 5000 });
      await creation.exited;
      for (const launch of op.launches()) op.markLaunchTerminal(launch.id);
      op.recordResourceAbsence(receipt);
      expect(op.launches().find(l => l.id === deletion.launch.id)).toMatchObject({ phase: "resolved", resolution: "target-absent", reconciled: true, terminal: true, exitCode: null });
      expect(op.launches().find(l => l.id === creation.launch.id)).toMatchObject({ phase: "granted", reconciled: false, terminal: true, exitCode: null });
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
    } finally { op.finish(); }
  });
  test("export parent preparation never creates or enters a legacy registry tree", async () => {
    const root = project("a"); const registryDir = path.join(root, "registry");
    const op = await ProjectOperation.open(root, { storePath, legacyInputs: { ...legacyInputs, registryDir } });
    try {
      expect(() => op.prepareTarget(root, "registry/subdir/output.env", "env")).toThrow("PATH_CONFLICT");
      expect(() => op.prepareTarget(root, "REGISTRY/output.env", "env")).toThrow("PATH_CONFLICT");
      expect(existsSync(registryDir)).toBe(false);
      expect(existsSync(path.join(root, "REGISTRY"))).toBe(false);
    } finally { op.finish(); }
  });
  test("two allocators probing the same port cannot commit duplicate claims or a partial name", async () => {
    const a = project("a"); const b = project("b");
    const first = await open(a); const second = await open(b);
    try {
      // Both have observed the same unclaimed default, before either insert.
      expect(first.excludedPorts().has(3000)).toBe(false);
      expect(second.excludedPorts().has(3000)).toBe(false);
      await first.allocate(allocation(a, "a"), claims("a", 3000), targets(a));
      await expect(second.allocate(allocation(b, "b"), claims("b", 3000), targets(b))).rejects.toThrow("PORT_CLAIM_CONFLICT");
      expect(ProjectOperation.inspect(b, storePath)?.claims).toEqual([]);
      await second.allocate(allocation(b, "b", 49152), claims("b", 49152), targets(b));
      expect(ProjectOperation.inspect(a, storePath)?.allocation?.state.ports).toEqual({ APP_PORT: 3000 });
      expect(ProjectOperation.inspect(b, storePath)?.allocation?.state.ports).toEqual({ APP_PORT: 49152 });
    } finally { first.finish(); second.finish(); }
  });

  test("a peer's inspection and clean cannot release or rewrite another root", async () => {
    const a = project("a"); const b = project("b");
    const first = await open(a);
    await first.allocate(allocation(a, "a"), claims("a", 3000), targets(a));
    first.file("env").publish(generated("a sentinel\n")); first.finish();
    const before = ProjectOperation.inspect(a, storePath);
    const bytes = readFileSync(storePath);
    expect(ProjectOperation.inspect(b, storePath)).toBe(null);
    expect(readFileSync(storePath)).toEqual(bytes);
    const peer = await open(b);
    await peer.allocate(allocation(b, "b", 3001), claims("b", 3001), targets(b));
    await retire(peer); peer.finish();
    expect(ProjectOperation.inspect(a, storePath)).toEqual(before);
    expect(readFileSync(path.join(a, ".localnet.env"), "utf8")).toBe(generated("a sentinel\n"));
  });

  test("store-leaf symlinks permit read-only inspection without changing bytes and refuse writers", async () => {
    const root = project("a"); const owner = await open(root);
    await owner.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
    owner.finish();
    const alias = path.join(base, "store-alias.sqlite");
    symlinkSync(storePath, alias);
    const before = readFileSync(storePath);
    const expected = ProjectOperation.inspect(root, storePath);
    expect(ProjectOperation.inspect(root, alias)).toEqual(expected);
    expect(readFileSync(storePath)).toEqual(before);
    await expect(ProjectOperation.open(root, { storePath: alias, legacyInputs })).rejects.toThrow("LEASE_STORE_UNAVAILABLE");
    expect(readFileSync(storePath)).toEqual(before);
  });

  test("root symlinks share one operation, and a finished capability is fenced", async () => {
    const root = project("a"); const alias = path.join(base, "alias"); symlinkSync(root, alias);
    const op = await open(root);
    await expect(open(alias)).rejects.toThrow("BUSY");
    await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root)); op.finish();
    expect(() => op.update(allocation(root, "a"), "running")).toThrow("Operation has closed");
    expect(ProjectOperation.inspect(alias, storePath)?.projectId).toBe(ProjectOperation.inspect(root, storePath)?.projectId);
  });

  test("prefix overlap refuses even when the exact namespace keys differ", async () => {
    const a = project("a"); const b = project("b");
    const first = await open(a); const second = await open(b);
    try {
      await first.allocate(allocation(a, "a"), [{ domain: "container", resource: "localnet-a-", prefix: true }], targets(a));
      await expect(second.allocate(allocation(b, "b"), [{ domain: "container", resource: "localnet-a-child-", prefix: true }], targets(b))).rejects.toThrow("NAME_CONFLICT");
    } finally { first.finish(); second.finish(); }
  });

  test("same-name and cross-role file aliases refuse, leaving the peer bytes intact", async () => {
    const a = project("a"); const b = project("a/nested");
    const first = await open(a); const second = await open(b);
    try {
      await first.allocate(allocation(a, "a"), claims("a", 3000), [
        ...targets(a), { role: "kubeconfig", target: prepareFileTarget(a, "nested/Kubeconfig", "kubeconfig") },
      ]);
      first.file("kubeconfig").publish(kubeconfig);
      await expect(second.allocate(allocation(b, "b"), claims("a", 3001), targets(b))).rejects.toThrow("NAME_CONFLICT");
      await expect(second.allocate(allocation(b, "b"), claims("b", 3001), [
        ...targets(b).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(b, "kubeconfig", "env") },
      ])).rejects.toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(b, "Kubeconfig"), "utf8")).toBe(kubeconfig);
      expect(ProjectOperation.inspect(b, storePath)?.claims).toEqual([]);
    } finally { first.finish(); second.finish(); }
  });

  test("files silo did not generate are refused without alteration", async () => {
    const root = project("a"); writeFileSync(path.join(root, ".localnet.env"), "foreign\n");
    const op = await open(root);
    try {
      await expect(op.allocate(allocation(root, "a"), claims("a", 3000), targets(root))).rejects.toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe("foreign\n");
      expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual([]);
    } finally { op.finish(); }
  });

  test("an uncaptured creating tool keeps its port, even after its executor is absent", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      const running = await startOwnedCommand(op, ["/bin/sh", "-c", "exit 17"], { kind: "uncertain-create", effect: "create", timeoutMs: 5000 });
      const result = await running.exited;
      op.recordCommandResult(result.launch);
      expect(result.exitCode).toBe(17);
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: "3000" });
    } finally { op.finish(); }
  });

  test("a supervisor that refuses startup reports its diagnostic without executing the tool", async () => {
    const root = project("a"); const op = await open(root);
    const bin = path.join(base, "bin"); mkdirSync(bin);
    const supervisor = path.join(bin, "janitor");
    writeFileSync(supervisor, '#!/bin/sh\necho "supervisor fixture: no runtime configured" >&2\nexit 78\n');
    chmodSync(supervisor, 0o755);
    const canary = path.join(root, "must-not-exist");
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      await expect(startOwnedCommand(op, ["/bin/sh", "-c", "printf executed > must-not-exist"], {
        kind: "refused-supervisor", effect: "create", timeoutMs: 5000, env: { SILO_JANITOR: supervisor },
      })).rejects.toMatchObject({
        code: "LAUNCH_FAILED",
        message: expect.stringContaining("supervisor fixture: no runtime configured"),
        details: expect.objectContaining({ supervisorExitCode: 78 }),
      });
      expect(existsSync(canary)).toBe(false);
      expect(op.launches()).toMatchObject([{ phase: "planned", reconciled: false }]);
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: "3000" });
    } finally { op.finish(); }
  });

  test("a journaled completion ends the command, with its exit code and output, when its supervisor outlives the executor", async () => {
    const root = project("a"); const op = await open(root);
    const bin = path.join(base, "bin"); mkdirSync(bin);
    // Reproduces Janitor 0.3.1 on macOS: it can consume its one-shot child-exit
    // event before the exit is observable, then wait until its owner dies.
    writeFileSync(path.join(bin, "janitor"), [
      "#!/usr/bin/perl",
      'shift @ARGV while @ARGV && $ARGV[0] ne "--"; shift @ARGV;',
      "my $child = fork(); if ($child == 0) { setpgrp(0, 0); exec @ARGV; exit 127; }",
      "waitpid($child, 0); my $status = $? >> 8;",
      "$SIG{TERM} = sub { exit $status };",
      "sleep 120; exit 70;",
    ].join("\n"));
    chmodSync(path.join(bin, "janitor"), 0o755);
    const ran = path.join(root, "ran");
    let running: Awaited<ReturnType<typeof startOwnedCommand>> | undefined;
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      running = await startOwnedCommand(op, ["/bin/sh", "-c", `printf tool-done; touch '${ran}'`], { kind: "parked-supervisor", effect: "none", timeoutMs: 120_000, env: { SILO_JANITOR: path.join(bin, "janitor") } });
      const deadline = Date.now() + 10_000;
      while (!existsSync(ran)) { assert(Date.now() < deadline, "tool did not run"); await Bun.sleep(20); }
      // This store uses the parent journal, so the test writes the executor's
      // fact. It records a failure the parked supervisor's own exit cannot show.
      const db = new Database(storePath);
      try {
        db.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(op.projectId, op.generation, running.launch.id,
          JSON.stringify({ projectId: op.projectId, generation: op.generation, launchId: running.launch.id, leaderPid: running.launch.leaderPid, groupId: running.launch.groupId, started: true, exitCode: 3, completedAt: new Date().toISOString() }));
      } finally { db.close(); }
      const result = await running.exited;
      expect(result.exitCode).toBe(3);
      expect(result.stdout).toBe("tool-done");
      expect(processAbsent(running.launch.supervisorPid)).toBe(true);
    } finally { running?.stop(); op.finish(); }
  }, 30_000);

  test("an until-stop command outlives the operation that started it, then stops and reconciles", async () => {
    const root = project("a"); let op = await open(root);
    const started = path.join(root, "started");
    let running: Awaited<ReturnType<typeof startOwnedCommand>> | undefined;
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      running = await startOwnedCommand(op, ["/bin/sh", "-c", `touch '${started}'; exec sleep 60`], { kind: "tilt-up", effect: "workload", timeoutMs: null, capture: false });
      const deadline = Date.now() + 10_000;
      while (!existsSync(started)) { assert(Date.now() < deadline, "tool did not run"); await Bun.sleep(20); }
      op.finish();
      let settled = false;
      running.exited.then(() => { settled = true; }, () => { settled = true; });
      // Spans the completion poll's backoff from 50 ms up to its 1 s ceiling.
      await Bun.sleep(3000);
      expect(settled).toBe(false);
      expect(processAbsent(running.launch.supervisorPid)).toBe(false);
      running.stop();
      const result = await running.exited;
      expect(result.exitCode).not.toBe(0);
      expect(processAbsent(running.launch.supervisorPid)).toBe(true);
      op = await open(root);
      expect(op.recordCommandResult(result.launch)).toMatchObject({ id: running.launch.id, phase: "exited", exitCode: result.exitCode });
      expect(op.launches().find(l => l.id === running?.launch.id)).toMatchObject({ phase: "exited", exitCode: result.exitCode });
    } finally { running?.stop(); op.finish(); }
  }, 30_000);

  test("a successful exact deletion retry reconciles terminal completed deletions", async () => {
    const root = project("a"); const op = await open(root);
    const command = ["/bin/sh", "-c", "if test -f attempted; then exit 0; else touch attempted; exit 17; fi"];
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      await expect(runOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 })).rejects.toThrow("COMMAND_FAILED");
      const failed = op.launches()[0]!; op.markLaunchTerminal(failed.id);
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
      await runOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 });
      expect(op.launches().every(launch => launch.phase === "exited" && launch.reconciled)).toBe(true);
      await retire(op);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  });

  test("recovery folds a durable successful deletion retry before releasing claims", async () => {
    const root = project("retry-crash");
    let op = await open(root);
    const command = ["/bin/sh", "-c", "if test -f attempted; then exit 0; else touch attempted; exit 17; fi"];
    try {
      await op.allocate(allocation(root, "retry-crash"), claims("retry-crash", 3000), targets(root));
      await expect(runOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 })).rejects.toThrow("COMMAND_FAILED");
      op.markLaunchTerminal(op.launches()[0]!.id);
      const retry = await startOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 });
      const result = await retry.exited;
      expect(result.exitCode).toBe(0);
      // Persist the executor fact at the interruption boundary: the parent has
      // not imported it or reconciled the earlier failed request.
      const db = new Database(storePath);
      try {
        db.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(op.projectId, op.generation, retry.launch.id,
          JSON.stringify({ projectId: op.projectId, generation: op.generation, launchId: retry.launch.id, leaderPid: retry.launch.leaderPid, groupId: retry.launch.groupId, started: true, exitCode: 0, completedAt: "2026-11-05T02:21:00Z" }));
      } finally { db.close(); }
      op.finish();
      op = await open(root, true);
      for (const launch of op.launches()) op.markLaunchTerminal(launch.id);
      op.applyCompletions();
      expect(op.launches().every(launch => launch.phase === "exited" && launch.reconciled)).toBe(true);
      await retire(op);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  });

  test("an earlier successful deletion cannot reconcile a later failed request", async () => {
    const root = project("delete-order"); const op = await open(root);
    const command = ["/bin/sh", "-c", "if test -f successful; then exit 17; else touch successful; exit 0; fi"];
    try {
      await op.allocate(allocation(root, "delete-order"), claims("delete-order", 3000), targets(root));
      await runOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 });
      for (const launch of op.launches()) op.markLaunchTerminal(launch.id);
      await expect(runOwnedCommand(op, command, { kind: "owned-delete", effect: "delete", timeoutMs: 5000 })).rejects.toThrow("COMMAND_FAILED");
      for (const launch of op.launches()) op.markLaunchTerminal(launch.id);
      op.applyCompletions();
      expect(op.launches().find(l => l.phase === "exited" && l.exitCode === 17)?.reconciled).toBe(false);
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: "3000" });
    } finally { op.finish(); }
  });

  test("corrupt stores refuse instead of opening an empty allocation domain", async () => {
    const root = project("a"); mkdirSync(path.dirname(storePath), { recursive: true }); writeFileSync(storePath, "not sqlite");
    await expect(open(root)).rejects.toThrow("LEASE_STORE_UNAVAILABLE");
    expect(readFileSync(storePath, "utf8")).toBe("not sqlite");
  });

  test("a retired root obtains a fresh project ID and an old writer cannot overwrite it", async () => {
    const root = project("a"); const first = await open(root);
    await first.allocate(allocation(root, "a"), claims("a", 3000), targets(root)); await retire(first); first.finish();
    expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    const second = await open(root);
    try {
      await second.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      expect(second.projectId).not.toBe(first.projectId);
      expect(second.generation).toBe(1);
      expect(() => first.file("env").publish(generated("late callback"))).toThrow("Operation has closed");
    } finally { second.finish(); }
  });

  test("a moved folder is a new project", async () => {
    const original = project("original");
    const first = await open(original);
    first.finish();

    const replacement = path.join(base, "replacement");
    renameSync(original, replacement);
    expect(ProjectOperation.inspect(replacement, storePath)).toBeNull();
    const second = await open(replacement);
    try {
      expect(second.projectId).not.toBe(first.projectId);
      expect(second.root).toBe(fs.realpathSync(replacement));
    } finally { second.finish(); }
  });

  test("prune removes missing idle roots and preserves reachable, allocated and locked projects", async () => {
    const missing = project("missing"); const idle = await open(missing); idle.finish();
    const reachable = project("reachable"); (await open(reachable)).finish();
    const allocated = project("allocated"); const reserved = await open(allocated);
    await reserved.allocate(allocation(allocated, "allocated"), claims("allocated", 3000), targets(allocated));
    reserved.finish();
    const locked = project("locked"); const held = await open(locked);
    try {
      const roots = [missing, allocated, locked];
      for (const root of roots) renameSync(root, root + "-moved");
      expect(ProjectOperation.prune(storePath)).toEqual([{ root: path.join(fs.realpathSync(base), "missing"), projectId: idle.projectId }]);
      expect(ProjectOperation.prune(storePath)).toEqual([]);
      expect(ProjectOperation.inspect(allocated + "-moved", storePath)).toBeNull();
      const moved = await open(allocated + "-moved"); moved.finish();
      expect(moved.projectId).not.toBe(reserved.projectId);
      for (const root of roots) renameSync(root + "-moved", root);
      expect(ProjectOperation.inspect(missing, storePath)).toBeNull();
      expect(ProjectOperation.inspect(reachable, storePath)).not.toBeNull();
      expect(ProjectOperation.inspect(allocated, storePath)).toMatchObject({ projectId: reserved.projectId, claims: expect.arrayContaining(claims("allocated", 3000)) });
      expect(ProjectOperation.inspect(locked, storePath)).toMatchObject({ projectId: held.projectId, operation: { token: held.token } });
    } finally { held.finish(); }
  });

  test("database busy refuses without resetting another project's reservations", async () => {
    const a = project("a"); const b = project("b"); const first = await open(a);
    await first.allocate(allocation(a, "a"), claims("a", 3000), targets(a)); first.finish();
    const before = ProjectOperation.inspect(a, storePath);
    const connection = new Database(storePath);
    try {
      connection.exec("BEGIN IMMEDIATE");
      await expect(open(b)).rejects.toThrow("LEASE_STORE_UNAVAILABLE");
      connection.exec("ROLLBACK");
      expect(ProjectOperation.inspect(a, storePath)).toEqual(before);
    } finally { connection.close(); }
  }, 10_000);

  test("parent/final symlinks and absolute or escaping output paths are refused", async () => {
    const root = project("a"); const peer = project("peer"); symlinkSync(peer, path.join(root, "alias"));
    expect(() => prepareFileTarget(root, "alias/out.env", "env")).toThrow("PATH_CONFLICT");
    for (const output of ["../peer/out.env", "/tmp/out.env", "a/../out.env", "${HOME}/out.env", ".git/out", ".silo.lock", ".SILO.STARTUP"]) {
      expect(() => prepareFileTarget(root, output, "env")).toThrow();
    }
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      op.file("env").publish(generated("owned\n"));
      rmSync(op.file("env").path); writeFileSync(path.join(peer, "canary"), "peer\n"); symlinkSync(path.join(peer, "canary"), path.join(root, ".localnet.env"));
      expect(() => op.file("env").publish(generated("overwrite"))).toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(peer, "canary"), "utf8")).toBe("peer\n");
    } finally { op.finish(); }
  });

  test("a config edit cannot redirect snapshot cleanup to its selected replacement path", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root)); op.file("env").publish(generated("owned\n"));
      writeFileSync(path.join(root, "peer.env"), "peer\n");
      writeFileSync(path.join(root, "silo.toml"), 'version=1\noutput="peer.env"\n[ports]\nAPP_PORT=3000\n');
      op.file("env").remove();
      expect(existsSync(path.join(root, ".localnet.env"))).toBe(false);
      expect(readFileSync(path.join(root, "peer.env"), "utf8")).toBe("peer\n");
      await retire(op);
    } finally { op.finish(); }
  });

  test("mixed-role output aliases and an active config target cannot receive two file capabilities", async () => {
    const root = project("a"); const op = await open(root);
    try {
      const duplicate = prepareFileTarget(root, "one.env", "env");
      await expect(op.allocate(allocation(root, "a"), claims("a", 3000), [
        ...targets(root).filter(t => t.role !== "env"), { role: "env", target: duplicate }, { role: "kubeconfig", target: duplicate },
      ])).rejects.toThrow("PATH_CONFLICT");
      await expect(op.allocate(allocation(root, "a"), claims("a", 3000), [
        ...targets(root).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(root, "silo.toml", "env") },
      ])).rejects.toThrow("PATH_CONFLICT");
      expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual([]);
    } finally { op.finish(); }
  });

  test("a generation cannot drop a published file role before owner cleanup", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), [
        ...targets(root), { role: "kubeconfig", target: prepareFileTarget(root, "kubeconfig", "kubeconfig") },
      ]);
      op.file("kubeconfig").publish(kubeconfig);
      const before = ProjectOperation.inspect(root, storePath);
      await expect(op.allocate(allocation(root, "a", 3001), claims("a", 3001), targets(root))).rejects.toThrow("PATH_CONFLICT");
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
      expect(readFileSync(path.join(root, "kubeconfig"), "utf8")).toBe(kubeconfig);
      op.file("kubeconfig").remove();
      await op.allocate(allocation(root, "a", 3001), claims("a", 3001), targets(root));
      expect(ProjectOperation.inspect(root, storePath)?.files.map(file => file.role).sort()).toEqual(["config", "env", "lock"]);
      await retire(op);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  });

  test("a generated file is cleaned before its path changes spelling", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      op.file("env").publish(generated("owned snapshot\n"));
      const before = ProjectOperation.inspect(root, storePath);
      await expect(op.allocate(allocation(root, "a", 3001), claims("a", 3001), [
        ...targets(root).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(root, ".LOCALNET.ENV", "env") },
      ])).rejects.toThrow("PATH_CONFLICT");
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe(generated("owned snapshot\n"));
    } finally { op.finish(); }
  });

  test("real gated commands see the durable grant, and a failed checkpoint never executes a tool", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      const code = 'import {Database} from "bun:sqlite"; const db=new Database(process.argv[1],{readonly:true}); const row=db.query("SELECT receipt FROM launches WHERE id=(SELECT id FROM launches ORDER BY rowid DESC LIMIT 1)").get(); console.log(JSON.parse(row.receipt).phase); db.close();';
      const result = await runOwnedCommand(op, [process.execPath, "-e", code, storePath], { kind: "grant-observer", effect: "none", timeoutMs: 5000 });
      expect(result.stdout.trim()).toBe("granted");
      expect(result.launch.groupId).toBe(result.launch.leaderPid);
      expect(result.launch.groupId).not.toBe(result.launch.supervisorPid);
      const db = new Database(storePath);
      db.exec("CREATE TRIGGER fail_grant BEFORE UPDATE ON launches BEGIN SELECT RAISE(FAIL, 'fixture checkpoint failure'); END");
      const canary = path.join(root, "must-not-exist");
      try {
        await expect(startOwnedCommand(op, [process.execPath, "-e", 'await Bun.write(process.argv[1], "executed")', canary], { kind: "refused-grant", effect: "hook", timeoutMs: 5000 })).rejects.toThrow("fixture checkpoint failure");
        expect(existsSync(canary)).toBe(false);
      } finally { db.exec("DROP TRIGGER fail_grant"); db.close(); }
    } finally { op.finish(); }
  }, 15_000);

  const externalAddress = Object.values(os.networkInterfaces()).flat().find(address => address?.family === "IPv4" && !address.internal)?.address;
  for (const hostname of ["127.0.0.1", ...(externalAddress ? [externalAddress] : [])]) test(`a declared listener on ${hostname} blocks retirement and reallocation before snapshots are removed`, async () => {
    const root = project("a");
    const listener = Bun.listen({ hostname, port: 0, socket: { data() {} } });
    const port = listener.port; listener.stop();
    const op = await ProjectOperation.open(root, { storePath, legacyInputs });
    try {
      await op.allocate(allocation(root, "a", port), claims("a", port), targets(root));
      op.file("env").publish(generated("owned sentinel\n"));
      const squatter = Bun.serve({ hostname, port, fetch: () => new Response("squatter") });
      try {
        await expect(op.prepareRetirement()).rejects.toThrow("CLEANUP_REQUIRED");
        await expect(op.allocate(allocation(root, "a", port + 1), claims("a", port + 1), targets(root))).rejects.toThrow("CLEANUP_REQUIRED");
        expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe(generated("owned sentinel\n"));
        expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: String(port) });
        expect(await (await fetch(`http://${hostname}:${port}`)).text()).toBe("squatter");
      } finally { await squatter.stop(true); }
      const proof = await op.prepareRetirement();
      expect(() => op.planLaunch({ kind: "late-create", command: ["true"], effect: "create" })).toThrow("OPERATION_SEALED");
      expect(() => op.file("env").publish(generated("late write"))).toThrow("OPERATION_SEALED");
      op.file("env").remove(); op.retire(proof);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  }, 180_000);

  test("an outgoing connection's local port does not block retirement", async () => {
    const root = project("a");
    const server = net.createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const client = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
    try {
      await once(client, "connect");
      const port = client.localPort!;
      const op = await ProjectOperation.open(root, { storePath, legacyInputs });
      try {
        await op.allocate(allocation(root, "a", port), claims("a", port), targets(root));
        op.file("env").publish(generated("owned sentinel\n"));
        const proof = await op.prepareRetirement();
        op.file("env").remove(); op.retire(proof);
        expect(ProjectOperation.inspect(root, storePath)).toBeNull();
      } finally { op.finish(); }
    } finally { client.destroy(); server.close(); }
  }, 180_000);

  for (const hostname of ["127.0.0.1", "::1"] as const) test(`connected UDP on ${hostname} permits retirement while its peerless peer refuses`, async () => {
    const root = project("udp");
    const sockets = await connectedUdp(hostname);
    const { peer, client } = sockets;
    const op = await ProjectOperation.open(root, { storePath, legacyInputs });
    try {
      await op.allocate(allocation(root, "udp", peer.port), claims("udp", peer.port), targets(root));
      op.file("env").publish(generated("UDP sentinel\n"));
      await expect(op.prepareRetirement()).rejects.toThrow("CLEANUP_REQUIRED");
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe(generated("UDP sentinel\n"));
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: String(peer.port) });
      peer.close();
      // A later connection can take an already reserved port; retirement must
      // distinguish that socket from the peerless listener above.
      await op.allocate(allocation(root, "udp", client.port), claims("udp", client.port), targets(root));
      await expect(op.prepareRetirement()).rejects.toThrow("CLEANUP_REQUIRED");
      await sockets.releaseListeners();
      const proof = await op.prepareRetirement();
      op.file("env").remove(); op.retire(proof);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
      expect(existsSync(path.join(root, ".localnet.env"))).toBe(false);
    } finally { op.finish(); await sockets.close(); }
  }, 180_000);

  for (const failure of ["tcp6 missing", "udp6 missing", "both missing", "malformed row", "read error", "listing error", "incomplete listing"] as const) {
    test(`${failure} retains claims and snapshots on retirement and replacement`, async () => {
      const root = project("uncertain");
      const listenerProbe = failure === "listing error" || failure === "incomplete listing"
        ? createListenerProbe({ platform: "darwin", listSockets: async () => {
          if (failure === "listing error") throw new Error("observation failed");
          return { exitCode: 0, stdout: "p123\0\n", stderr: "" };
        } })
        : createListenerProbe({ platform: "linux", exists: async () => true, readTable: async function* (file) {
          if (failure === "read error") throw new Error("observation failed");
          if ((failure === "tcp6 missing" && file.endsWith("tcp6")) ||
              (failure === "udp6 missing" && file.endsWith("udp6")) ||
              (failure === "both missing" && file.endsWith("6"))) throw Object.assign(new Error("missing"), { code: "ENOENT" });
          yield "sl local_address rem_address st\n" + (failure === "malformed row" ? "0: 0100007F:C350 00000000:0000\n" : "");
        } });
      const op = await ProjectOperation.open(root, { storePath, legacyInputs, listenerProbe });
      try {
        await op.allocate(allocation(root, "uncertain", 50000), claims("uncertain", 50000), targets(root));
        op.file("env").publish(generated("owned sentinel\n"));
        const before = ProjectOperation.inspect(root, storePath);
        await expect(op.prepareRetirement()).rejects.toThrow();
        await expect(op.allocate(allocation(root, "uncertain", 50001), claims("uncertain", 50001), targets(root))).rejects.toThrow();
        expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
        expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe(generated("owned sentinel\n"));
      } finally { op.finish(); }
    });
  }

});

test("an env file claimed by another project is refused with an output folder as the way out", async () => {
  const outer = project("outer");
  const inner = project("outer/web");
  const holder = await open(inner);
  try {
    await holder.allocate(allocation(inner, "inner", 4300), claims("inner", 4300), targets(inner));
  } finally { holder.finish(); }
  const held = ProjectOperation.inspect(inner, storePath);

  const withOutput = (output: string) => [
    { role: "env" as const, target: prepareFileTarget(outer, output, "env") },
    ...targets(outer).filter(t => t.role !== "env"),
  ];
  const requester = await open(outer);
  try {
    const refusal = await requester.allocate(allocation(outer, "outer", 4301), claims("outer", 4301), withOutput("web/.localnet.env"))
      .then(() => null, (error: unknown) => error);
    expect(refusal).toMatchObject({ code: "PATH_CONFLICT", details: { owner: fs.realpathSync(inner) } });
    const text = (refusal as Error).message;
    expect(text).toContain(`belongs to ${fs.realpathSync(inner)}`);
    expect(text).toContain("set output to a file in another folder of this project");
    expect(text).toContain("Another instance name does not help");
    expect(text).not.toContain("choose another name");

    await requester.allocate(allocation(outer, "outer", 4301), claims("outer", 4301), withOutput("silo-out/.localnet.env"));
    writeEnvAndLockfile(requester);
    expect(readFileSync(path.join(outer, "silo-out/.localnet.env"), "utf8")).toContain("4301");
  } finally { requester.finish(); }
  expect(ProjectOperation.inspect(inner, storePath)).toEqual(held);
});

test("busy store maps SQLITE_BUSY to LEASE_STORE_UNAVAILABLE across prune, release and SlotQueue", async () => {
  const root = project("busy-map");
  const first = await open(root);
  try {
    await first.allocate(allocation(root, "busy-map", 4261), claims("busy-map", 4261), targets(root));
  } finally { first.finish(); }
  const queue = new SlotQueue(storePath);
  expect(queue.runs()).toEqual([]);

  const holder = new Database(storePath);
  try {
    holder.exec("BEGIN IMMEDIATE");
    expect(() => ProjectOperation.prune(storePath)).toThrow("LEASE_STORE_UNAVAILABLE");
    await expect(ProjectOperation.release(first.projectId, storePath)).rejects.toThrow("LEASE_STORE_UNAVAILABLE");
    expect(() => queue.runs()).toThrow("LEASE_STORE_UNAVAILABLE");
    holder.exec("ROLLBACK");
  } finally { holder.close(); }
}, 25_000);


describe("generated files", () => {
  const withKubeconfig = (root: string) => [...targets(root), { role: "kubeconfig" as const, target: prepareFileTarget(root, "out/kubeconfig", "kubeconfig") }];

  test("missing and edited files are written again, with their folder", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), withKubeconfig(root));
      expect(writeEnvAndLockfile(op).changed).toBe(true);
      op.file("kubeconfig").publish(kubeconfig);
      const files = [".localnet.env", ".silo.lock", "out/kubeconfig"].map(file => path.join(root, file));
      const before = files.map(file => readFileSync(file, "utf8"));
      expect(writeEnvAndLockfile(op).changed).toBe(false);

      writeFileSync(files[0]!, before[0] + "EDITED=1\n");
      rmSync(files[1]!); rmSync(path.join(root, "out"), { recursive: true });
      expect(writeEnvAndLockfile(op).changed).toBe(true);
      op.file("kubeconfig").publish(kubeconfig);
      expect(files.map(file => readFileSync(file, "utf8"))).toEqual(before);

      for (const file of files) rmSync(file);
      expect(op.removeFiles()).toEqual([]);
      await retire(op);
    } finally { op.finish(); }
  });

  test("a file somebody else put in place is neither overwritten nor deleted, and does not block cleanup", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), withKubeconfig(root));
      writeEnvAndLockfile(op);
      const foreign = { ".localnet.env": "SECRET=1\n", ".silo.lock": "{}\n", "out/kubeconfig": "apiVersion: v1\nextensions:\n- name: other\n" };
      for (const [file, content] of Object.entries(foreign)) writeFileSync(path.join(root, file), content);
      expect(() => op.file("env").publish(generated("new"))).toThrow("PATH_CONFLICT");
      expect(() => op.file("kubeconfig").publish(kubeconfig)).toThrow("PATH_CONFLICT");
      expect(op.removeFiles().map(file => path.relative(op.root, file)).sort()).toEqual(Object.keys(foreign).sort());
      for (const [file, content] of Object.entries(foreign)) expect(readFileSync(path.join(root, file), "utf8")).toBe(content);
      await retire(op);
    } finally { op.finish(); }
  });

  test("cleanup does not follow a symbolic link to another project's generated files", async () => {
    const root = project("a"); const peer = project("peer"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), withKubeconfig(root));
      op.file("env").publish(generated("a")); op.file("kubeconfig").publish(kubeconfig);
      writeFileSync(path.join(peer, "env"), generated("peer")); writeFileSync(path.join(peer, "kubeconfig"), kubeconfig);
      rmSync(path.join(root, ".localnet.env")); symlinkSync(path.join(peer, "env"), path.join(root, ".localnet.env"));
      rmSync(path.join(root, "out"), { recursive: true }); symlinkSync(peer, path.join(root, "out"));
      op.removeFiles();
      expect(readFileSync(path.join(peer, "env"), "utf8")).toBe(generated("peer"));
      expect(readFileSync(path.join(peer, "kubeconfig"), "utf8")).toBe(kubeconfig);
    } finally { op.finish(); }
  });

  test("a copied folder replaces the files it carries and leaves the original's alone", async () => {
    const root = project("a"); const op = await open(root);
    await op.allocate(allocation(root, "a"), claims("a", 3000), withKubeconfig(root));
    writeEnvAndLockfile(op); op.file("kubeconfig").publish(kubeconfig); op.finish();
    const original = readFileSync(path.join(root, ".localnet.env"), "utf8");
    const copy = path.join(base, "copy"); fs.cpSync(root, copy, { recursive: true });
    const second = await open(copy);
    try {
      expect(second.projectId).not.toBe(op.projectId);
      await second.allocate(allocation(copy, "copy", 3001), claims("copy", 3001), withKubeconfig(copy));
      writeEnvAndLockfile(second);
      expect(readFileSync(path.join(copy, ".localnet.env"), "utf8")).toContain("APP_PORT=3001");
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe(original);
    } finally { second.finish(); }
  });
});

test("CI exports append to the runner's file", async () => {
  const root = project("a"); const op = await open(root); const file = path.join(base, "github.env");
  try {
    await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
    writeFileSync(file, "BEFORE=1\n");
    appendGithubEnv(op, file);
    const exported = readFileSync(file, "utf8");
    expect(exported).toStartWith("BEFORE=1\n");
    for (const line of ["APP_PORT=3000", "COMPOSE_PROJECT_NAME=localnet-a", `SILO_PROJECT_ID=${op.projectId}`, "SILO_GENERATION=1"]) expect(exported).toContain(`${line}\n`);
  } finally { op.finish(); }
});

test("a project stored by silo 1.4 keeps its identity, whatever its disk and folder numbers were", async () => {
  const root = project("a"); const op = await open(root);
  await op.allocate(allocation(root, "a"), claims("a", 3000), [...targets(root), { role: "kubeconfig", target: prepareFileTarget(root, "kubeconfig", "kubeconfig") }]);
  writeEnvAndLockfile(op); op.finish();
  const temporary = path.join(root, `.silo-${op.projectId}-interrupted.tmp`); writeFileSync(temporary, "interrupted");
  writeFileSync(path.join(root, "kubeconfig"), "unmarked");
  storeAsRelease14(storePath);
  const db = new Database(storePath);
  try {
    db.query("UPDATE files SET receipt = json_set(receipt, '$.pending', json(?)) WHERE role = 'env'").run(JSON.stringify({ action: "publish", temporary, identity: "99/9", hash: digest("interrupted") }));
    db.query("INSERT INTO sinks (project_id, generation, target_key, receipt) VALUES (?, 1, 'sink', '{}')").run(op.projectId);
  } finally { db.close(); }

  expect(ProjectOperation.inspect(root, storePath)).toMatchObject({ projectId: op.projectId, generation: 1 });
  const adopted = await open(root);
  try {
    expect(adopted.projectId).toBe(op.projectId);
    expect(existsSync(temporary)).toBe(false);
    expect(ProjectOperation.inspect(root, storePath)?.claims).toEqual(expect.arrayContaining(claims("a", 3000)));
    expect(ProjectOperation.inspect(root, storePath)?.claims).toHaveLength(2);
    adopted.file("kubeconfig").publish(kubeconfig);
    expect(readFileSync(path.join(root, "kubeconfig"), "utf8")).toBe(kubeconfig);
    expect(adopted.removeFiles()).toEqual([]);
    await retire(adopted);
  } finally { adopted.finish(); }
});
