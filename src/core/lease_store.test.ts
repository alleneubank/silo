import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { ProjectOperation, digest, processAbsent } from "./lease_store";
import { SlotQueue } from "./slot_store";
import { fileIdentity, prepareFileTarget } from "./file_target";
import { appendGithubEnv, writeEnvAndLockfile } from "./env";
import { runOwnedCommand, startOwnedCommand, stopOwnedCommand } from "./owned_command";
import type { Allocation, Claim, FileReceipt, Launch } from "./lease_types";
import { ObservedBackendReceiptSchema, resourceReceiptKey } from "./lease_types";
import { createListenerProbe } from "./socket_listeners";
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
const targets = (root: string) => [
  { role: "env" as const, target: prepareFileTarget(root, ".localnet.env", "env") },
  { role: "lock" as const, target: prepareFileTarget(root, ".silo.lock", "lock") },
  { role: "config" as const, target: prepareFileTarget(root, "silo.toml", "config") },
];
const open = (root: string, recover = false) => ProjectOperation.open(root, { storePath, legacyInputs, recover, listenerProbe: async () => true });
const retire = async (owner: ProjectOperation) => owner.retire(await owner.prepareRetirement());
const injectReceipt = (owner: ProjectOperation, receipt: FileReceipt) => {
  const db = new Database(storePath);
  try { db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(receipt), owner.projectId, owner.generation, receipt.role); }
  finally { db.close(); }
};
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
    first.file("env").publish("a sentinel\n"); first.finish();
    const before = ProjectOperation.inspect(a, storePath);
    const bytes = readFileSync(storePath);
    expect(ProjectOperation.inspect(b, storePath)).toBe(null);
    expect(readFileSync(storePath)).toEqual(bytes);
    const peer = await open(b);
    await peer.allocate(allocation(b, "b", 3001), claims("b", 3001), targets(b));
    await retire(peer); peer.finish();
    expect(ProjectOperation.inspect(a, storePath)).toEqual(before);
    expect(readFileSync(path.join(a, ".localnet.env"), "utf8")).toBe("a sentinel\n");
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
      first.file("kubeconfig").publish("a kubeconfig\n");
      await expect(second.allocate(allocation(b, "b"), claims("a", 3001), targets(b))).rejects.toThrow("NAME_CONFLICT");
      await expect(second.allocate(allocation(b, "b"), claims("b", 3001), [
        ...targets(b).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(b, "kubeconfig", "env") },
      ])).rejects.toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(b, "Kubeconfig"), "utf8")).toBe("a kubeconfig\n");
      expect(ProjectOperation.inspect(b, storePath)?.claims).toEqual([]);
    } finally { first.finish(); second.finish(); }
  });

  test("unreceipted generated files are refused without alteration", async () => {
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
      expect(() => first.file("env").publish("late callback")).toThrow("Operation has closed");
    } finally { second.finish(); }
  });

  test("a missing recorded root cannot capture another path with its device and inode", async () => {
    const original = project("original");
    const first = await open(original);
    first.finish();

    // A rename preserves the device and inode, reproducing reuse at a new path deterministically.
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
      await expect(open(allocated + "-moved")).rejects.toThrow("ROOT_CONFLICT");
      await expect(open(locked + "-moved")).rejects.toThrow("ROOT_CONFLICT");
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

  test("snapshot replacement, hardlinks and parent swaps refuse without deleting foreign bytes", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      const env = op.file("env"); env.publish("owned\n");
      const replacement = path.join(root, "replacement"); writeFileSync(replacement, "foreign\n");
      renameSync(replacement, env.path);
      expect(() => env.remove()).toThrow("PATH_CHANGED");
      expect(readFileSync(env.path, "utf8")).toBe("foreign\n");
      expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: "3000" });
    } finally { op.finish(); }
    const linked = project("linked"); const linkedOp = await open(linked);
    try {
      await linkedOp.allocate(allocation(linked, "linked"), claims("linked", 3001), targets(linked));
      linkedOp.file("env").publish("linked owner\n");
      linkSync(linkedOp.file("env").path, path.join(linked, "hardlink"));
      expect(() => linkedOp.file("env").remove()).toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(linked, "hardlink"), "utf8")).toBe("linked owner\n");
    } finally { linkedOp.finish(); }
  });

  test("parent/final symlinks and absolute or escaping output paths are refused", async () => {
    const root = project("a"); const peer = project("peer"); symlinkSync(peer, path.join(root, "alias"));
    expect(() => prepareFileTarget(root, "alias/out.env", "env")).toThrow("PATH_CONFLICT");
    for (const output of ["../peer/out.env", "/tmp/out.env", "a/../out.env", "${HOME}/out.env", ".git/out", ".silo.lock", ".SILO.STARTUP"]) {
      expect(() => prepareFileTarget(root, output, "env")).toThrow();
    }
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      op.file("env").publish("owned\n");
      rmSync(op.file("env").path); writeFileSync(path.join(peer, "canary"), "peer\n"); symlinkSync(path.join(peer, "canary"), path.join(root, ".localnet.env"));
      expect(() => op.file("env").publish("overwrite")).toThrow("PATH_CONFLICT");
      expect(readFileSync(path.join(peer, "canary"), "utf8")).toBe("peer\n");
    } finally { op.finish(); }
  });

  test("a config edit cannot redirect snapshot cleanup to its selected replacement path", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root)); op.file("env").publish("owned\n");
      writeFileSync(path.join(root, "peer.env"), "peer\n");
      writeFileSync(path.join(root, "silo.toml"), 'version=1\noutput="peer.env"\n[ports]\nAPP_PORT=3000\n');
      op.file("env").remove();
      expect(existsSync(path.join(root, ".localnet.env"))).toBe(false);
      expect(readFileSync(path.join(root, "peer.env"), "utf8")).toBe("peer\n");
      await retire(op);
    } finally { op.finish(); }
  });

  test("interrupted rename resumes its recorded inode, and refuses an unrelated replacement", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root)); op.file("env").publish("old\n");
      const receipt = op.fileReceipt("env")!; const temporary = path.join(root, ".interrupted.tmp");
      writeFileSync(temporary, "new generation\n"); const identity = fileIdentity(temporary)!;
      injectReceipt(op, { ...receipt, pending: { action: "publish", temporary, identity, hash: digest("new generation\n") } });
      renameSync(temporary, receipt.target.path);
      op.file("env").recover();
      expect(op.fileReceipt("env")?.published?.identity).toBe(identity);
      expect(readFileSync(receipt.target.path, "utf8")).toBe("new generation\n");
      const next = op.fileReceipt("env")!; writeFileSync(temporary, "pending\n");
      injectReceipt(op, { ...next, pending: { action: "publish", temporary, identity: fileIdentity(temporary)!, hash: digest("pending\n") } });
      const foreign = path.join(root, "foreign"); writeFileSync(foreign, "foreign\n"); renameSync(foreign, receipt.target.path);
      expect(() => op.file("env").recover()).toThrow("PATH_CHANGED");
      expect(readFileSync(receipt.target.path, "utf8")).toBe("foreign\n");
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
      op.file("kubeconfig").publish("owned cluster snapshot\n");
      const before = ProjectOperation.inspect(root, storePath);
      await expect(op.allocate(allocation(root, "a", 3001), claims("a", 3001), targets(root))).rejects.toThrow("CLEANUP_REQUIRED");
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
      expect(readFileSync(path.join(root, "kubeconfig"), "utf8")).toBe("owned cluster snapshot\n");
      op.file("kubeconfig").remove();
      await op.allocate(allocation(root, "a", 3001), claims("a", 3001), targets(root));
      expect(op.fileReceipt("kubeconfig")).toBe(null);
      await retire(op);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  });

  test("a folded file claim cannot transfer a receipt to a different path spelling", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      op.file("env").publish("owned snapshot\n");
      const before = ProjectOperation.inspect(root, storePath);
      await expect(op.allocate(allocation(root, "a", 3001), claims("a", 3001), [
        ...targets(root).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(root, ".LOCALNET.ENV", "env") },
      ])).rejects.toThrow("PATH_CONFLICT");
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe("owned snapshot\n");
    } finally { op.finish(); }
  });

  for (const action of ["publish", "delete"] as const) test(`pending ${action} retains ownership until parent synchronization succeeds on retry`, async () => {
    const root = project("a"); const op = await open(root);
    const synchronize = fs.fsyncSync;
    let failed = false;
    let synchronizedParents = 0;
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      if (action === "delete") op.file("env").publish("owned snapshot\n");
      const fault = spyOn(fs, "fsyncSync").mockImplementation(fd => {
        const parent = fs.fstatSync(fd).isDirectory();
        if (parent && !failed) { failed = true; throw new Error("injected parent fsync failure"); }
        synchronize(fd);
        if (parent) synchronizedParents++;
      });
      try {
        expect(() => action === "publish" ? op.file("env").publish("owned snapshot\n") : op.file("env").remove()).toThrow("injected parent fsync failure");
        expect(existsSync(path.join(root, ".localnet.env"))).toBe(action === "publish");
        expect(ProjectOperation.inspect(root, storePath)?.files.find(f => f.role === "env")?.pending?.action).toBe(action);
        await expect(op.allocate(allocation(root, "a", 3001), claims("a", 3001), targets(root))).rejects.toThrow("INCOMPLETE_EXPORT");
        expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: "3000" });
        op.file("env").recover();
        expect(synchronizedParents).toBe(1);
        expect(ProjectOperation.inspect(root, storePath)?.files.find(f => f.role === "env")?.pending).toBe(null);
        expect(op.fileReceipt("env")?.published === null).toBe(action === "delete");
      } finally { fault.mockRestore(); }
    } finally { op.finish(); }
  });

  for (const failure of ["short write", "interrupted write"] as const) test(`a CI ${failure} remains uncertain and blocks both claim transfer and retirement`, async () => {
    const root = project("a"); const peerRoot = project("b");
    const op = await open(root); const peer = await open(peerRoot);
    const sink = path.join(base, "github.env");
    const write = fs.writeSync;
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), targets(root));
      await peer.allocate(allocation(peerRoot, "b", 3001), claims("b", 3001), targets(peerRoot));
      const fault = spyOn(fs, "writeSync").mockImplementation((fd, content) => {
        const bytes = Buffer.from(String(content));
        if (failure === "short write") return write(fd, bytes, 0, 4);
        write(fd, bytes);
        throw new Error("interrupted append");
      });
      try { expect(() => op.appendGithubEnv(sink, "NAME=é\n")).toThrow(failure === "short write" ? "INCOMPLETE_EXPORT" : "interrupted append"); }
      finally { fault.mockRestore(); }
      const expected = failure === "short write" ? "NAME" : "NAME=é\n";
      expect(readFileSync(sink, "utf8")).toBe(expected);
      const before = ProjectOperation.inspect(root, storePath);
      expect(before?.sinks).toHaveLength(1);
      expect(() => peer.appendGithubEnv(sink, "PEER=1\n")).toThrow("PATH_CONFLICT");
      await expect(op.allocate(allocation(root, "a", 3002), claims("a", 3002), targets(root))).rejects.toThrow("CLEANUP_REQUIRED");
      await expect(retire(op)).rejects.toThrow("CLEANUP_REQUIRED");
      expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
      expect(readFileSync(sink, "utf8")).toBe(expected);
    } finally { op.finish(); peer.finish(); }
  });

  test("CI sinks reject snapshot aliases and concurrent writers while sequential appends remain append-only", async () => {
    const a = project("a"); const b = project("b"); const first = await open(a); const second = await open(b);
    const sink = path.join(base, "github.env");
    try {
      await first.allocate(allocation(a, "a"), claims("a", 3000), targets(a)); await second.allocate(allocation(b, "b", 3001), claims("b", 3001), targets(b));
      writeEnvAndLockfile(first);
      const sentinel = readFileSync(first.file("env").path, "utf8");
      expect(() => first.appendGithubEnv(first.file("env").path, "bad\n")).toThrow("PATH_CONFLICT");
      expect(readFileSync(first.file("env").path, "utf8")).toBe(sentinel);
      const target = prepareFileTarget(base, "github.env", "sink"); first.claimSink(target);
      expect(() => second.appendGithubEnv(sink, "peer\n")).toThrow("PATH_CONFLICT");
      first.completeSink(target);
      first.appendGithubEnv(sink, "first\n"); second.appendGithubEnv(sink, "second\n");
      expect(readFileSync(sink, "utf8")).toBe("first\nsecond\n");
      appendGithubEnv(first, path.join(base, "github-export.env"));
      const exported = readFileSync(path.join(base, "github-export.env"), "utf8");
      expect(exported).toContain("APP_PORT=3000\n"); expect(exported).toContain("COMPOSE_PROJECT_NAME=localnet-a\n");
      expect(exported).toContain(`SILO_PROJECT_ID=${first.projectId}\n`); expect(exported).toContain("SILO_GENERATION=1\n");
    } finally { first.finish(); second.finish(); }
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
      op.file("env").publish("owned sentinel\n");
      const squatter = Bun.serve({ hostname, port, fetch: () => new Response("squatter") });
      try {
        await expect(op.prepareRetirement()).rejects.toThrow("CLEANUP_REQUIRED");
        await expect(op.allocate(allocation(root, "a", port + 1), claims("a", port + 1), targets(root))).rejects.toThrow("CLEANUP_REQUIRED");
        expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe("owned sentinel\n");
        expect(ProjectOperation.inspect(root, storePath)?.claims).toContainEqual({ domain: "host-port", resource: String(port) });
        expect(await (await fetch(`http://${hostname}:${port}`)).text()).toBe("squatter");
      } finally { await squatter.stop(true); }
      const proof = await op.prepareRetirement();
      expect(() => op.planLaunch({ kind: "late-create", command: ["true"], effect: "create" })).toThrow("OPERATION_SEALED");
      expect(() => op.file("env").publish("late write")).toThrow("OPERATION_SEALED");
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
        op.file("env").publish("owned sentinel\n");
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
      op.file("env").publish("UDP sentinel\n");
      await expect(op.prepareRetirement()).rejects.toThrow("CLEANUP_REQUIRED");
      expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe("UDP sentinel\n");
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
        op.file("env").publish("owned sentinel\n");
        const before = ProjectOperation.inspect(root, storePath);
        await expect(op.prepareRetirement()).rejects.toThrow();
        await expect(op.allocate(allocation(root, "uncertain", 50001), claims("uncertain", 50001), targets(root))).rejects.toThrow();
        expect(ProjectOperation.inspect(root, storePath)).toEqual(before);
        expect(readFileSync(path.join(root, ".localnet.env"), "utf8")).toBe("owned sentinel\n");
      } finally { op.finish(); }
    });
  }

  test("a physically replaced parent cannot redirect owned cleanup", async () => {
    const root = project("a"); const op = await open(root);
    try {
      await op.allocate(allocation(root, "a"), claims("a", 3000), [
        ...targets(root).filter(t => t.role !== "env"), { role: "env", target: prepareFileTarget(root, "output/out.env", "env") },
      ]);
      op.file("env").publish("owner\n");
      renameSync(path.join(root, "output"), path.join(root, "saved")); mkdirSync(path.join(root, "output")); writeFileSync(path.join(root, "output/out.env"), "peer\n");
      expect(() => op.file("env").remove()).toThrow("PATH_CHANGED");
      expect(readFileSync(path.join(root, "output/out.env"), "utf8")).toBe("peer\n");
      expect(readFileSync(path.join(root, "saved/out.env"), "utf8")).toBe("owner\n");
    } finally { op.finish(); }
  });
});

describe("volume device-number recovery (#108)", () => {
  const rewriteStoredDevice = (oldDev: string, newDev: string, projectId?: string) => {
    const db = new Database(storePath);
    try {
      const projects = projectId
        ? db.query<{ id: string; physical_root: string }, [string]>("SELECT id, physical_root FROM projects WHERE id = ?").all(projectId)
        : db.query<{ id: string; physical_root: string }, []>("SELECT id, physical_root FROM projects WHERE retired = 0").all();
      for (const p of projects) {
        if (p.physical_root.startsWith(`${oldDev}/`)) {
          db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${newDev}/${p.physical_root.slice(oldDev.length + 1)}`, p.id);
        }
      }
      const files = projectId
        ? db.query<{ project_id: string; generation: number; role: string; receipt: string }, [string]>("SELECT project_id, generation, role, receipt FROM files WHERE project_id = ?").all(projectId)
        : db.query<{ project_id: string; generation: number; role: string; receipt: string }, []>("SELECT project_id, generation, role, receipt FROM files").all();
      for (const f of files) {
        const r = JSON.parse(f.receipt) as FileReceipt;
        if (r.target.parentDevice === oldDev) {
          r.target.parentDevice = newDev;
          r.target.key = `${newDev}/${r.target.key.slice(oldDev.length + 1)}`;
        }
        if (r.published?.identity.startsWith(`${oldDev}/`)) {
          r.published.identity = `${newDev}/${r.published.identity.slice(oldDev.length + 1)}`;
        }
        if (r.pending?.action === "publish" && r.pending.identity.startsWith(`${oldDev}/`)) {
          r.pending.identity = `${newDev}/${r.pending.identity.slice(oldDev.length + 1)}`;
        }
        db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(r), f.project_id, f.generation, f.role);
      }
      const fclaims = projectId
        ? db.query<{ resource: string; project_id: string; generation: number }, [string]>("SELECT resource, project_id, generation FROM claims WHERE domain = 'file-target' AND project_id = ?").all(projectId)
        : db.query<{ resource: string; project_id: string; generation: number }, []>("SELECT resource, project_id, generation FROM claims WHERE domain = 'file-target'").all();
      for (const c of fclaims) {
        if (c.resource.startsWith(`${oldDev}/`)) {
          db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?")
            .run(`${newDev}/${c.resource.slice(oldDev.length + 1)}`, c.resource, c.project_id, c.generation);
        }
      }
      const sinks = projectId
        ? db.query<{ project_id: string; generation: number; target_key: string; receipt: string }, [string]>("SELECT project_id, generation, target_key, receipt FROM sinks WHERE project_id = ?").all(projectId)
        : db.query<{ project_id: string; generation: number; target_key: string; receipt: string }, []>("SELECT project_id, generation, target_key, receipt FROM sinks").all();
      for (const s of sinks) {
        if (s.target_key.startsWith(`${oldDev}/`)) {
          const nextKey = `${newDev}/${s.target_key.slice(oldDev.length + 1)}`;
          const receipt = JSON.parse(s.receipt) as { target: { parentDevice: string; key: string } };
          receipt.target.parentDevice = newDev;
          receipt.target.key = nextKey;
          db.query("UPDATE sinks SET target_key = ?, receipt = ? WHERE project_id = ? AND generation = ? AND target_key = ?")
            .run(nextKey, JSON.stringify(receipt), s.project_id, s.generation, s.target_key);
        }
      }
    } finally { db.close(); }
  };

  test("R1: unmoved project recovers across changed st_dev; inspect stays read-only and open refreshes all tables", async () => {
    const root = project("unmoved");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "unmoved", 4100), claims("unmoved", 4100), targets(root));
      writeEnvAndLockfile(first);
    } finally { first.finish(); }

    const st = fs.statSync(root, { bigint: true });
    const realDev = String(st.dev);
    const oldDev = String(st.dev + 77n);
    rewriteStoredDevice(realDev, oldDev);

    const beforeBytes = readFileSync(storePath);
    const inspected = ProjectOperation.inspect(root, storePath);
    expect(inspected?.projectId).toBe(first.projectId);
    expect(inspected?.claims).toContainEqual({ domain: "host-port", resource: "4100" });
    expect(readFileSync(storePath)).toEqual(beforeBytes);

    const recovered = await open(root);
    try {
      recovered.file("env").verify();
      recovered.file("lock").verify();
      const db = new Database(storePath, { readonly: true });
      try {
        expect(db.query<{ physical_root: string }, [string]>("SELECT physical_root FROM projects WHERE id = ?").get(first.projectId)?.physical_root).toBe(`${realDev}/${st.ino}`);
        const envClaim = db.query<{ resource: string }, [string]>("SELECT resource FROM claims WHERE domain = 'file-target' AND project_id = ? AND resource LIKE '%/.localnet.env'").get(first.projectId)?.resource;
        expect(envClaim).toBe(`${realDev}/${st.ino}/.localnet.env`);
      } finally { db.close(); }
      const proof = await recovered.prepareRetirement();
      recovered.file("env").remove();
      recovered.file("lock").remove();
      recovered.retire(proof);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { recovered.finish(); }
  });

  test("R2 & Finding 4: recycled inode at same path and different inode fail closed with observed reason and warnings", async () => {
    const root = project("recycled");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "recycled", 4101), claims("recycled", 4101), targets(root));
      writeEnvAndLockfile(first);
    } finally { first.finish(); }

    const oldSt = fs.statSync(root, { bigint: true });
    rmSync(root, { recursive: true });
    await Bun.sleep(5);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "silo.toml"), 'version = 1\n[ports]\nAPP_PORT = 4101\n');
    const newSt = fs.statSync(root, { bigint: true });

    // Different inode on same device -> reports different inode + permanent-loss and leftover-file warnings
    if (newSt.ino !== oldSt.ino) {
      await expect(open(root)).rejects.toThrow(/different directory inode.*permanently gives up.*PATH_CONFLICT/s);
    }

    // Simulate recycled inode at same path with changed device number (no matching snapshots on disk)
    const db = new Database(storePath);
    try {
      db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${newSt.dev + 55n}/${newSt.ino}`, first.projectId);
    } finally { db.close(); }
    await expect(open(root)).rejects.toThrow(/none of its generated files could be verified.*permanently gives up.*PATH_CONFLICT/s);
    expect(() => ProjectOperation.inspect(root, storePath)).toThrow("ROOT_CONFLICT");
    expect(ProjectOperation.listAllocated(storePath)).toEqual([{ projectId: first.projectId, root: fs.realpathSync(root), generation: 1 }]);
  });

  test("V1: interrupted final delete (lock unlinked before checkpoint) and pending ~/.kube delete recover across device change", async () => {
    const root = project("interrupted-del");
    const kubeDir = path.join(base, "fake-kube");
    mkdirSync(kubeDir, { recursive: true });
    const first = await open(root);
    try {
      const kubeTarget = prepareFileTarget(kubeDir, "silo-demo", "kubeconfig");
      await first.allocate(allocation(root, "interrupted-del", 4102), claims("interrupted-del", 4102), [
        ...targets(root), { role: "kubeconfig", target: kubeTarget },
      ]);
      writeEnvAndLockfile(first);
      first.file("kubeconfig").publish("apiVersion: v1\n");
      // Simulate down --clean removed env cleanly, then set pending:delete on lock & kubeconfig and unlinked both before checkpointing
      first.file("env").remove();
      const lockReceipt = first.fileReceipt("lock")!;
      const kubeReceipt = first.fileReceipt("kubeconfig")!;
      injectReceipt(first, { ...lockReceipt, pending: { action: "delete" } });
      injectReceipt(first, { ...kubeReceipt, pending: { action: "delete" } });
      rmSync(lockReceipt.target.path);
      rmSync(kubeReceipt.target.path);
    } finally { first.finish(); }

    const st = fs.statSync(root, { bigint: true });
    rewriteStoredDevice(String(st.dev), String(st.dev + 88n));

    expect(ProjectOperation.inspect(root, storePath)?.projectId).toBe(first.projectId);
    const recovered = await open(root, true);
    try {
      recovered.file("lock").recover();
      recovered.file("kubeconfig").recover();
      await retire(recovered);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { recovered.finish(); }
  });

  test("V2: failed first up (no snapshot published) with silo.toml replaced recovers for new rows, refuses legacy 1.4.x rows without rootBirthtimeNs, and fails closed when birthtimeNs is 0n", async () => {
    // New row (stores rootBirthtimeNs): recovers across device change even after silo.toml replacement
    const newRoot = project("no-snap-new");
    const firstNew = await open(newRoot);
    try {
      const snap = allocation(newRoot, "ns-n", 4104);
      snap.state.createdAt = new Date().toISOString();
      await firstNew.allocate(snap, claims("ns-n", 4104), targets(newRoot));
    } finally { firstNew.finish(); }
    rmSync(path.join(newRoot, "silo.toml"));
    writeFileSync(path.join(newRoot, "silo.toml"), 'version = 1\n[ports]\nAPP_PORT = 4199\n');
    const newSt = fs.statSync(newRoot, { bigint: true });
    rewriteStoredDevice(String(newSt.dev), String(newSt.dev + 44n), firstNew.projectId);

    // When birthtimeNs is 0n and no snapshot exists, fail closed
    const realStatSync = fs.statSync;
    const zeroBirth = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === fs.realpathSync(newRoot) && typeof res === "object" && "birthtimeNs" in res) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { birthtimeNs: 0n });
      }
      return res;
    }) as typeof fs.statSync);
    try {
      expect(() => ProjectOperation.inspect(newRoot, storePath)).toThrow(/no directory birth time/);
    } finally { zeroBirth.mockRestore(); }

    expect(ProjectOperation.inspect(newRoot, storePath)?.projectId).toBe(firstNew.projectId);
    const recoveredNew = await open(newRoot);
    try {
      await retire(recoveredNew);
      expect(ProjectOperation.inspect(newRoot, storePath)).toBeNull();
    } finally { recoveredNew.finish(); }

    // Legacy 1.4.x row (no snapshot and no stored rootBirthtimeNs): must refuse with dedicated text & manual release steps
    const legacyRoot = project("no-snap-legacy");
    const firstLegacy = await open(legacyRoot);
    try {
      const snap = allocation(legacyRoot, "ns-l", 4103);
      snap.state.createdAt = new Date().toISOString();
      await firstLegacy.allocate(snap, claims("ns-l", 4103), targets(legacyRoot));
    } finally { firstLegacy.finish(); }
    const db = new Database(storePath);
    try {
      const row = db.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(firstLegacy.projectId)!;
      const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
      delete parsed.rootBirthtimeNs;
      db.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), firstLegacy.projectId);
    } finally { db.close(); }
    const legacySt = fs.statSync(legacyRoot, { bigint: true });
    rewriteStoredDevice(String(legacySt.dev), String(legacySt.dev + 45n), firstLegacy.projectId);

    const legacyPattern = new RegExp(`ROOT_CONFLICT.*no recorded snapshot file remains on disk and this older record has no stored directory birth time.*only reserved ports and names.*attach that disk first.*silo release ${firstLegacy.projectId}`, "s");
    expect(() => ProjectOperation.inspect(legacyRoot, storePath)).toThrow(legacyPattern);
    await expect(open(legacyRoot)).rejects.toThrow(legacyPattern);
  });

  test("V5: twin volumes with identical path, inode and silo.toml bytes but no snapshot refuse the second volume (both new and 1.4.5 records)", async () => {
    for (const legacy of [false, true]) {
      const vol1 = project(`twin-v1-${legacy ? "145" : "new"}`);
      await Bun.sleep(5);
      const vol2 = project(`twin-v2-${legacy ? "145" : "new"}`);
      writeFileSync(path.join(vol2, "silo.toml"), readFileSync(path.join(vol1, "silo.toml")));

      const first = await open(vol1);
      try {
        const snap = allocation(vol1, `twin-${legacy ? "145" : "new"}`, legacy ? 4109 : 4105);
        snap.state.createdAt = new Date().toISOString();
        await first.allocate(snap, claims(snap.state.name, snap.state.ports.APP_PORT!), targets(vol1));
      } finally { first.finish(); }

      if (legacy) {
        const db = new Database(storePath);
        try {
          const row = db.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(first.projectId)!;
          const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
          delete parsed.rootBirthtimeNs;
          db.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), first.projectId);
        } finally { db.close(); }
      }

      const v1Real = fs.realpathSync(vol1);
      const v1St = fs.statSync(v1Real, { bigint: true });
      const v2St = fs.statSync(vol2, { bigint: true });
      expect(v2St.birthtimeNs).not.toBe(v1St.birthtimeNs);
      renameSync(vol1, `${vol1}-detached`);
      renameSync(vol2, vol1);

      const realStatSync = fs.statSync;
      const twinStat = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
        const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
        if (String(p) === v1Real && typeof res === "object" && "ino" in res) {
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: v1St.dev + 91n, ino: v1St.ino });
        }
        return res;
      }) as typeof fs.statSync);
      try {
        const expected = legacy ? /ROOT_CONFLICT.*no stored directory birth time/s : /ROOT_CONFLICT.*birth time does not match/s;
        expect(() => ProjectOperation.inspect(vol1, storePath)).toThrow(expected);
        await expect(open(vol1)).rejects.toThrow(expected);
      } finally { twinStat.mockRestore(); }
    }
  });

  test("V3 & Finding 2: edited .localnet.env across device change recovers once original bytes are restored, and sinks refresh claims", async () => {
    const root = project("edited-env");
    const peerRoot = project("sink-peer");
    const sinkFile = path.join(base, "github-env.txt");
    writeFileSync(sinkFile, "");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "edited-env", 4106), claims("edited-env", 4106), targets(root));
      writeEnvAndLockfile(first);
      // Record an uncertain sink claim as well
      const sinkTarget = first.prepareTarget(path.dirname(sinkFile), path.basename(sinkFile), "sink");
      first.claimSink(sinkTarget);
    } finally { first.finish(); }

    const envPath = path.join(root, ".localnet.env");
    const originalBytes = readFileSync(envPath);
    // Edit in place (same inode, changed bytes)
    writeFileSync(envPath, originalBytes.toString("utf8") + "# local edit\n");

    const st = fs.statSync(root, { bigint: true });
    rewriteStoredDevice(String(st.dev), String(st.dev + 66n));

    // First writable open refreshes root, parentDevice, keys, published.identity, and sink claim; verify() still refuses modified bytes
    const duringEdit = await open(root);
    try {
      expect(() => duringEdit.file("env").verify()).toThrow("PATH_CHANGED");
    } finally { duringEdit.finish(); }

    // Sink claim under the new device still blocks another project from appending to the same runner file
    const peer = await open(peerRoot);
    try {
      await peer.allocate(allocation(peerRoot, "sink-peer", 4107), claims("sink-peer", 4107), targets(peerRoot));
      expect(() => appendGithubEnv(peer, sinkFile)).toThrow("PATH_CONFLICT");
    } finally { peer.finish(); }

    // Restoring original bytes in place now allows verify() and clean removal
    writeFileSync(envPath, originalBytes);
    const restored = await open(root);
    try {
      restored.file("env").verify();
      restored.file("env").remove();
      expect(existsSync(envPath)).toBe(false);
    } finally { restored.finish(); }
  });

  test("V4 & Finding 3: two projects whose device numbers were swapped both recover, and a stale idle row with existing path does not block", async () => {
    const rootP = project("swap-p");
    const rootQ = project("swap-q");
    const rootIdle = project("stale-idle");
    const pReal = fs.realpathSync(rootP);
    const qReal = fs.realpathSync(rootQ);
    const idleReal = fs.realpathSync(rootIdle);
    const realStatSync = fs.statSync;
    const realLstatSync = fs.lstatSync;

    // Virtualize two volumes D1=10001n and D2=10002n where P and Q share root inode 500n
    let swapped = false;
    const mapStat = (p: fs.PathLike, res: unknown): unknown => {
      if (!res || typeof res !== "object" || !("dev" in res) || !("ino" in res)) return res;
      const target = String(p);
      const isP = target === pReal || target.startsWith(`${pReal}${path.sep}`);
      const isQ = target === qReal || target.startsWith(`${qReal}${path.sep}`);
      const isIdle = target === idleReal || target.startsWith(`${idleReal}${path.sep}`);
      if (!isP && !isQ && !isIdle) return res;
      const dev = isP ? (swapped ? 10002n : 10001n) : isQ ? (swapped ? 10001n : 10002n) : (swapped ? 10003n : 10004n);
      const ino = (target === pReal || target === qReal) ? 500n : (res as fs.BigIntStats).ino;
      return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev, ino });
    };
    const statSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapStat(p, realStatSync(p, opts as Parameters<typeof fs.statSync>[1]))) as typeof fs.statSync);
    const lstatSpy = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapStat(p, realLstatSync(p, opts as Parameters<typeof fs.lstatSync>[1]))) as typeof fs.lstatSync);
    try {
      const opP = await open(rootP);
      try {
        await opP.allocate(allocation(rootP, "swap-p", 4110), claims("swap-p", 4110), targets(rootP));
        writeEnvAndLockfile(opP);
      } finally { opP.finish(); }
      const opQ = await open(rootQ);
      try {
        await opQ.allocate(allocation(rootQ, "swap-q", 4111), claims("swap-q", 4111), targets(rootQ));
        writeEnvAndLockfile(opQ);
      } finally { opQ.finish(); }
      // Idle row whose path still exists (as 1.4.0 left behind)
      const opIdle = await open(rootIdle);
      opIdle.finish();

      // Swap devices D1 <-> D2 (and move idle's device 10004 -> 10003)
      swapped = true;

      // Opening P refreshes BOTH P (10001/500 -> 10002/500) and Q (10002/500 -> 10001/500) atomically
      const pAfter = await open(rootP);
      try {
        pAfter.file("env").verify();
        pAfter.file("lock").verify();
      } finally { pAfter.finish(); }
      const qAfter = await open(rootQ);
      try {
        qAfter.file("env").verify();
        qAfter.file("lock").verify();
        const proofQ = await qAfter.prepareRetirement();
        qAfter.file("env").remove();
        qAfter.file("lock").remove();
        qAfter.retire(proofQ);
      } finally { qAfter.finish(); }

      // New project occupying stale idle's old physical_root (10004/idleIno) discards the stale idle row even though idleReal still exists
      const newcomer = project("newcomer");
      const newReal = fs.realpathSync(newcomer);
      const idleIno = realStatSync(idleReal, { bigint: true }).ino;
      statSpy.mockImplementation(((p: fs.PathLike, opts?: unknown) => {
        const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
        if (String(p) === newReal && typeof res === "object" && "dev" in res) {
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: 10004n, ino: idleIno });
        }
        return mapStat(p, res);
      }) as typeof fs.statSync);
      const opNew = await open(newcomer);
      opNew.finish();
    } finally {
      statSpy.mockRestore();
      lstatSpy.mockRestore();
    }
  });

  test("R6 & Finding 4: pending publish, sub-mountpoint output target, 1.4.0 retired/idle rows, and unprovable peer collision", async () => {
    const root = project("pending-pub");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "pending-pub", 4120), claims("pending-pub", 4120), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, "sub/out.env", "env") },
      ]);
      writeEnvAndLockfile(first);
      // Inject a pending publish on env whose temporary file sits in sub/
      const envReceipt = first.fileReceipt("env")!;
      const temp = path.join(root, "sub", ".pending-restart.tmp");
      writeFileSync(temp, "pending content\n");
      const tempId = fileIdentity(temp)!;
      injectReceipt(first, { ...envReceipt, pending: { action: "publish", temporary: temp, identity: tempId, hash: digest("pending content\n") } });
      // Insert a 1.4.0-style retired row with an old device number to ensure it never blocks refresh
      const db = new Database(storePath);
      try {
        db.query("INSERT INTO projects (id, root, digest, physical_root, retired, generation) VALUES (?, ?, ?, ?, 1, 0)")
          .run("retired-140", "/nonexistent/old", digest("/nonexistent/old"), "99999/1");
      } finally { db.close(); }
    } finally { first.finish(); }

    const rootSt = fs.statSync(root, { bigint: true });
    // Simulate different device on root AND a distinct device on sub/ (in-root mountpoint)
    rewriteStoredDevice(String(rootSt.dev), String(rootSt.dev + 33n), first.projectId);
    const db2 = new Database(storePath);
    try {
      const row = db2.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(first.projectId)!;
      const r = JSON.parse(row.receipt) as FileReceipt;
      const oldSubDev = "88888";
      const prevKey = r.target.key;
      const newSubKey = `${oldSubDev}/${r.target.parentInode}/out.env`;
      r.target.parentDevice = oldSubDev;
      r.target.key = newSubKey;
      if (r.published) r.published.identity = `${oldSubDev}/${r.published.identity.split("/")[1]}`;
      if (r.pending?.action === "publish") r.pending.identity = `${oldSubDev}/${r.pending.identity.split("/")[1]}`;
      db2.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), first.projectId);
      db2.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(newSubKey, prevKey, first.projectId);
    } finally { db2.close(); }

    const recovered = await open(root);
    try {
      recovered.file("env").recover();
      expect(readFileSync(path.join(root, "sub/out.env"), "utf8")).toBe("pending content\n");
      const proof = await recovered.prepareRetirement();
      recovered.file("env").remove();
      recovered.file("lock").remove();
      recovered.retire(proof);
    } finally { recovered.finish(); }

    // Previously this asserted that A was refused when deleted peer B held A's new physical_root.
    // Per specialist finding 1, A has its own proven record and must never wait on an unprovable
    // peer: B is parked on a unique stale placeholder device keeping its inode, ports and names,
    // while a brand-new project (no existing row) colliding with an unmounted or busy peer refuses.
    const peerForms = ["missing", "recloned", "unprovable", "busy", "file-at-path", "file-target-only"] as const;
    for (const [idx, form] of peerForms.entries()) {
      const a = project(`proven-a-${form}`);
      const b = project(`peer-b-${form}`);
      const portA = 4200 + idx * 2;
      const portB = 4201 + idx * 2;
      const opA = await open(a);
      try {
        await opA.allocate(allocation(a, `pa-${idx}`, portA), claims(`pa-${idx}`, portA), targets(a));
        writeEnvAndLockfile(opA);
      } finally { opA.finish(); }
      const opB = await open(b);
      try {
        await opB.allocate(allocation(b, `pb-${idx}`, portB), claims(`pb-${idx}`, portB), targets(b));
        writeEnvAndLockfile(opB);
      } finally { opB.finish(); }

      const aSt = fs.statSync(a, { bigint: true });
      const bSt = fs.statSync(b, { bigint: true });
      const fakeDevA = String(aSt.dev + BigInt(100 + idx));
      rewriteStoredDevice(String(aSt.dev), fakeDevA, opA.projectId);

      // Put B's stale record onto A's live device/inode (or only A's file-target key for the second route)
      const dbP = new Database(storePath);
      try {
        if (form === "file-target-only") {
          const bEnv = dbP.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(opB.projectId)!;
          const r = JSON.parse(bEnv.receipt) as FileReceipt;
          const oldKey = r.target.key;
          const collidingKey = `${aSt.dev}/${aSt.ino}/.localnet.env`;
          r.target.parentDevice = String(aSt.dev);
          r.target.parentInode = String(aSt.ino);
          r.target.key = collidingKey;
          dbP.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), opB.projectId);
          dbP.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(collidingKey, oldKey, opB.projectId);
        } else {
          dbP.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${aSt.dev}/${aSt.ino}`, opB.projectId);
        }
        if (form === "busy") {
          dbP.query("UPDATE projects SET operation_token = 'stale-busy', operation_pid = ? WHERE id = ?").run(process.pid, opB.projectId);
        }
      } finally { dbP.close(); }

      const bSaved = `${b}-unmounted`;
      if (form === "missing" || form === "file-target-only") {
        renameSync(b, bSaved);
      } else if (form === "recloned") {
        renameSync(b, bSaved);
        mkdirSync(b, { recursive: true });
        writeFileSync(path.join(b, "silo.toml"), 'version = 1\n[ports]\nAPP_PORT = 4299\n');
      } else if (form === "unprovable") {
        rmSync(path.join(b, ".localnet.env"));
        rmSync(path.join(b, ".silo.lock"));
      } else if (form === "file-at-path") {
        renameSync(b, bSaved);
        writeFileSync(b, "now a regular file\n");
      }

      // A always succeeds without being blocked by B
      const aRec = await open(a);
      try {
        aRec.file("env").verify();
        aRec.file("lock").verify();
        const proofA = await aRec.prepareRetirement();
        aRec.file("env").remove();
        aRec.file("lock").remove();
        aRec.retire(proofA);
      } finally { aRec.finish(); }

      // B kept its ports/names and moved onto a stale: placeholder device
      const dbCheck = new Database(storePath, { readonly: true });
      try {
        const bRow = dbCheck.query<{ physical_root: string; operation_token: string | null }, [string]>("SELECT physical_root, operation_token FROM projects WHERE id = ?").get(opB.projectId)!;
        if (form !== "file-target-only") {
          expect(bRow.physical_root).toMatch(new RegExp(`^stale:${opB.projectId}:.*/${aSt.ino}$`));
        }
        if (form === "busy") expect(bRow.operation_token).toBe("stale-busy");
        const bPort = dbCheck.query<{ resource: string }, [string]>("SELECT resource FROM claims WHERE domain = 'host-port' AND project_id = ?").get(opB.projectId)?.resource;
        expect(bPort).toBe(String(portB));
      } finally { dbCheck.close(); }

      // For the unmounted disk case, restore B's original inode and verify B recovers cleanly when it returns
      if (form === "missing") {
        renameSync(bSaved, b);
        const dbFixIno = new Database(storePath);
        try {
          dbFixIno.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`stale:${opB.projectId}:${aSt.dev}/${bSt.ino}`, opB.projectId);
        } finally { dbFixIno.close(); }
        const bBack = await open(b);
        try {
          bBack.file("env").verify();
          bBack.file("lock").verify();
          const proofB = await bBack.prepareRetirement();
          bBack.file("env").remove();
          bBack.file("lock").remove();
          bBack.retire(proofB);
        } finally { bBack.finish(); }
      }
    }

    // A brand-new project (creating) colliding with an unmounted or busy peer STILL refuses with Finding 3 texts
    const unmounted = project("creating-unmounted");
    const opU = await open(unmounted);
    try {
      await opU.allocate(allocation(unmounted, "unm", 4250), claims("unm", 4250), targets(unmounted));
      writeEnvAndLockfile(opU);
    } finally { opU.finish(); }
    const newcomer1 = project("newcomer-unmounted");
    const n1St = fs.statSync(newcomer1, { bigint: true });
    renameSync(unmounted, `${unmounted}-unmounted`);
    const dbN = new Database(storePath);
    try {
      dbN.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${n1St.dev}/${n1St.ino}`, opU.projectId);
    } finally { dbN.close(); }
    await expect(open(newcomer1)).rejects.toThrow(/separate disk that is not mounted.*attach that disk first/s);

    const busyPeer = project("creating-busy");
    const opBusy = await open(busyPeer);
    try {
      await opBusy.allocate(allocation(busyPeer, "busy-p", 4251), claims("busy-p", 4251), targets(busyPeer));
      writeEnvAndLockfile(opBusy);
    } finally { opBusy.finish(); }
    const newcomer2 = project("newcomer-busy");
    const n2St = fs.statSync(newcomer2, { bigint: true });
    const dbBusy = new Database(storePath);
    try {
      dbBusy.query("UPDATE projects SET physical_root = ?, operation_token = 'live-op', operation_pid = ? WHERE id = ?")
        .run(`${n2St.dev}/${n2St.ino}`, process.pid, opBusy.projectId);
    } finally { dbBusy.close(); }
    await expect(open(newcomer2)).rejects.toThrow(/active or unrecovered operation.*Wait for that operation to finish.*retry/s);
  });

  test("Note: nested mountpoint snapshot cannot prove a replaced root", async () => {
    const root = project("nested-mount");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "nested-mount", 4260), claims("nested-mount", 4260), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, "mnt/out.env", "env") },
      ]);
      writeEnvAndLockfile(first);
    } finally { first.finish(); }
    // Delete root-level .silo.lock so only mnt/out.env remains on disk, then simulate mnt/ being on another device than root
    rmSync(path.join(root, ".silo.lock"));
    const rootReal = fs.realpathSync(root);
    const mntReal = fs.realpathSync(path.join(root, "mnt"));
    const rootSt = fs.statSync(rootReal, { bigint: true });
    rewriteStoredDevice(String(rootSt.dev), String(rootSt.dev + 77n), first.projectId);

    const realStatSync = fs.statSync;
    const realLstatSync = fs.lstatSync;
    const nestedDev = rootSt.dev + 555n;
    const mapNested = (p: fs.PathLike, res: unknown): unknown => {
      if (!res || typeof res !== "object" || !("dev" in res)) return res;
      const s = String(p);
      if (s === mntReal || s.startsWith(`${mntReal}${path.sep}`)) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: nestedDev });
      }
      return res;
    };
    const s1 = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapNested(p, realStatSync(p, opts as Parameters<typeof fs.statSync>[1]))) as typeof fs.statSync);
    const s2 = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapNested(p, realLstatSync(p, opts as Parameters<typeof fs.lstatSync>[1]))) as typeof fs.lstatSync);
    try {
      expect(() => ProjectOperation.inspect(root, storePath)).toThrow("ROOT_CONFLICT");
      await expect(open(root)).rejects.toThrow("ROOT_CONFLICT");
    } finally { s1.mockRestore(); s2.mockRestore(); }
  });

  test("Note: busy store maps SQLITE_BUSY to LEASE_STORE_UNAVAILABLE across prune, release and SlotQueue", async () => {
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

  test("V7: aborted refresh transaction rolls back atomically so root, receipts and claims stay consistent", async () => {
    const root = project("atomic-rollback");
    const peer = project("claim-blocker");
    const first = await open(root);
    try {
      await first.allocate(allocation(root, "atomic-rollback", 4125), claims("atomic-rollback", 4125), targets(root));
      writeEnvAndLockfile(first);
    } finally { first.finish(); }
    const opPeer = await open(peer);
    try {
      await opPeer.allocate(allocation(peer, "claim-blocker", 4126), claims("claim-blocker", 4126), targets(peer));
      writeEnvAndLockfile(opPeer);
    } finally { opPeer.finish(); }

    const st = fs.statSync(root, { bigint: true });
    const oldDev = String(st.dev + 71n);
    rewriteStoredDevice(String(st.dev), oldDev, first.projectId);
    // Give opPeer a genuine live sink pointing at root/.localnet.env (same live physical parent) so refresh aborts mid-transaction on PATH_CONFLICT
    const collidingKey = `${st.dev}/${st.ino}/.localnet.env`;
    const db = new Database(storePath);
    try {
      db.query("INSERT INTO sinks (project_id, generation, target_key, receipt) VALUES (?, 1, ?, ?)")
        .run(opPeer.projectId, collidingKey, JSON.stringify({ target: prepareFileTarget(root, ".localnet.env", "sink"), state: "append-uncertain", operation: "live" }));
      db.query("INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES ('file-target', ?, ?, 1, 0)")
        .run(collidingKey, opPeer.projectId);
    } finally { db.close(); }

    const beforeProjects = new Database(storePath, { readonly: true }).query("SELECT id, physical_root FROM projects ORDER BY id").all();
    const beforeFiles = new Database(storePath, { readonly: true }).query("SELECT role, receipt FROM files WHERE project_id = ? ORDER BY role").all(first.projectId);
    await expect(open(root)).rejects.toThrow("PATH_CONFLICT");

    // Verify full rollback: no pending: placeholder, physical_root and files match pre-attempt state
    const afterDb = new Database(storePath, { readonly: true });
    try {
      expect(afterDb.query("SELECT id, physical_root FROM projects ORDER BY id").all()).toEqual(beforeProjects);
      expect(afterDb.query("SELECT role, receipt FROM files WHERE project_id = ? ORDER BY role").all(first.projectId)).toEqual(beforeFiles);
    } finally { afterDb.close(); }

    // Clear the conflicting live sink claim and verify the next open recovers cleanly
    const cleanDb = new Database(storePath);
    try {
      cleanDb.query("DELETE FROM sinks WHERE project_id = ? AND target_key = ?").run(opPeer.projectId, collidingKey);
      cleanDb.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(collidingKey, opPeer.projectId);
    } finally { cleanDb.close(); }
    const recovered = await open(root);
    try {
      recovered.file("env").verify();
      recovered.file("lock").verify();
    } finally { recovered.finish(); }
  });

  test("Spec2-1a: exchanged devices with nested output recreated in peer (before and after peer root refresh) never block proven project", async () => {
    for (const refreshPeerFirst of [false, true]) {
      const rootP = project(`nest-p-${refreshPeerFirst ? "after" : "before"}`);
      const rootQ = project(`nest-q-${refreshPeerFirst ? "after" : "before"}`);
      const pReal = fs.realpathSync(rootP);
      const qReal = fs.realpathSync(rootQ);
      const pCfgDir = path.join(pReal, "config");
      const qCfgDir = path.join(qReal, "config");
      mkdirSync(pCfgDir, { recursive: true });
      mkdirSync(qCfgDir, { recursive: true });

      const realStatSync = fs.statSync;
      const realLstatSync = fs.lstatSync;
      let swapped = false;
      let qCfgRecreated = false;
      const mapStat = (p: fs.PathLike, res: unknown): unknown => {
        if (!res || typeof res !== "object" || !("dev" in res) || !("ino" in res)) return res;
        const s = String(p);
        const isP = s === pReal || s.startsWith(`${pReal}${path.sep}`);
        const isQ = s === qReal || s.startsWith(`${qReal}${path.sep}`);
        if (!isP && !isQ) return res;
        const dev = isP ? (swapped ? 20002n : 20001n) : (swapped ? 20001n : 20002n);
        let ino = (res as fs.BigIntStats).ino;
        if (s === pReal || s === qReal) ino = 600n;
        else if (s === pCfgDir) ino = 17n;
        else if (s === qCfgDir) ino = qCfgRecreated ? 99n : 17n;
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev, ino });
      };
      const statSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapStat(p, realStatSync(p, opts as Parameters<typeof fs.statSync>[1]))) as typeof fs.statSync);
      const lstatSpy = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => mapStat(p, realLstatSync(p, opts as Parameters<typeof fs.lstatSync>[1]))) as typeof fs.lstatSync);
      try {
        const portP = refreshPeerFirst ? 4310 : 4300;
        const portQ = refreshPeerFirst ? 4311 : 4301;
        const opP = await open(rootP);
        try {
          await opP.allocate(allocation(rootP, `np-${portP}`, portP), claims(`np-${portP}`, portP), [
            ...targets(rootP).filter(t => t.role !== "env"),
            { role: "env", target: prepareFileTarget(rootP, "config/.env", "env") },
          ]);
          writeEnvAndLockfile(opP);
        } finally { opP.finish(); }
        const opQ = await open(rootQ);
        try {
          await opQ.allocate(allocation(rootQ, `nq-${portQ}`, portQ), claims(`nq-${portQ}`, portQ), [
            ...targets(rootQ).filter(t => t.role !== "env"),
            { role: "env", target: prepareFileTarget(rootQ, "config/.env", "env") },
          ]);
          writeEnvAndLockfile(opQ);
        } finally { opQ.finish(); }

        // Recreate Q's config/ folder (new inode 99 != 17) while Q's .silo.lock stays intact, then swap devices D1 <-> D2
        qCfgRecreated = true;
        swapped = true;

        if (refreshPeerFirst) {
          const qRefreshed = await open(rootQ);
          qRefreshed.finish();
        }

        const pAfter = await open(rootP);
        try {
          pAfter.file("env").verify();
          pAfter.file("lock").verify();
          const proof = await pAfter.prepareRetirement();
          pAfter.file("env").remove();
          pAfter.file("lock").remove();
          pAfter.retire(proof);
        } finally { pAfter.finish(); }

        // Q kept its ports, names and project record, with only its colliding env target parked
        const qStatus = ProjectOperation.inspect(rootQ, storePath);
        expect(qStatus?.projectId).toBe(opQ.projectId);
        expect(qStatus?.claims).toContainEqual({ domain: "host-port", resource: String(portQ) });
        expect(qStatus?.claims).toContainEqual({ domain: "instance-name", resource: `nq-${portQ}` });
      } finally {
        statSpy.mockRestore();
        lstatSpy.mockRestore();
      }
    }
  });

  test("Spec2-1b: peer with mode 000 root or unreadable snapshots never blocks proven project (root and target-only routes) and creating project refuses with ROOT_CONFLICT", async () => {
    const cases = [
      { route: "root", mode: "dir-000" },
      { route: "root", mode: "snap-000" },
      { route: "target-only", mode: "dir-000" },
      { route: "target-only", mode: "snap-000" },
    ] as const;
    const restorePerms: Array<() => void> = [];
    try {
      for (const [idx, item] of cases.entries()) {
        const a = project(`unreadable-a-${idx}`);
        const b = project(`unreadable-b-${idx}`);
        const portA = 4320 + idx * 2;
        const portB = 4321 + idx * 2;
        const opA = await open(a);
        try {
          await opA.allocate(allocation(a, `ua-${idx}`, portA), claims(`ua-${idx}`, portA), targets(a));
          writeEnvAndLockfile(opA);
        } finally { opA.finish(); }
        const opB = await open(b);
        try {
          await opB.allocate(allocation(b, `ub-${idx}`, portB), claims(`ub-${idx}`, portB), targets(b));
          writeEnvAndLockfile(opB);
        } finally { opB.finish(); }

        const aSt = fs.statSync(a, { bigint: true });
        rewriteStoredDevice(String(aSt.dev), String(aSt.dev + BigInt(300 + idx)), opA.projectId);
        const db = new Database(storePath);
        try {
          if (item.route === "root") {
            db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${aSt.dev}/${aSt.ino}`, opB.projectId);
          } else {
            const bEnv = db.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(opB.projectId)!;
            const r = JSON.parse(bEnv.receipt) as FileReceipt;
            const oldKey = r.target.key;
            const collidingKey = `${aSt.dev}/${aSt.ino}/.localnet.env`;
            r.target.parentDevice = String(aSt.dev);
            r.target.parentInode = String(aSt.ino);
            r.target.key = collidingKey;
            db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), opB.projectId);
            db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(collidingKey, oldKey, opB.projectId);
          }
        } finally { db.close(); }

        if (item.mode === "dir-000") {
          chmodSync(b, 0o000);
          restorePerms.push(() => chmodSync(b, 0o700));
        } else {
          chmodSync(path.join(b, ".localnet.env"), 0o000);
          chmodSync(path.join(b, ".silo.lock"), 0o000);
          restorePerms.push(() => { chmodSync(path.join(b, ".localnet.env"), 0o600); chmodSync(path.join(b, ".silo.lock"), 0o600); });
        }

        // Proven project A succeeds without touching peer B's disk
        const aRec = await open(a);
        try {
          aRec.file("env").verify();
          aRec.file("lock").verify();
          const proof = await aRec.prepareRetirement();
          aRec.file("env").remove();
          aRec.file("lock").remove();
          aRec.retire(proof);
        } finally { aRec.finish(); }
      }

      // Brand-new project (creating) colliding with a mode-000 peer whose inode matches refuses with ROOT_CONFLICT naming the peer and EACCES, never raw EACCES
      const lockedDir = project("creating-000-peer");
      const opLocked = await open(lockedDir);
      try {
        await opLocked.allocate(allocation(lockedDir, "c000", 4350), claims("c000", 4350), targets(lockedDir));
        writeEnvAndLockfile(opLocked);
      } finally { opLocked.finish(); }
      const newcomer = project("creating-000-newcomer");
      const lockedReal = fs.realpathSync(lockedDir);
      const newcomerReal = fs.realpathSync(newcomer);
      const lockedSt = fs.statSync(lockedReal, { bigint: true });
      const dbC = new Database(storePath);
      try {
        dbC.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${lockedSt.dev + 444n}/${lockedSt.ino}`, opLocked.projectId);
      } finally { dbC.close(); }
      chmodSync(lockedDir, 0o000);
      restorePerms.push(() => chmodSync(lockedDir, 0o700));
      const realStatSync = fs.statSync;
      const eqInoSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
        const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
        if (String(p) === newcomerReal && typeof res === "object" && "dev" in res && "ino" in res) {
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: lockedSt.dev + 444n, ino: lockedSt.ino });
        }
        return res;
      }) as typeof fs.statSync);
      try {
        await expect(open(newcomer)).rejects.toThrow(new RegExp(`ROOT_CONFLICT.*${opLocked.projectId}.*could not be read.*EACCES`, "s"));
      } finally { eqInoSpy.mockRestore(); }
    } finally {
      for (const restore of restorePerms.reverse()) restore();
    }
  });

  test("ROOT_CONFLICT prints only exact existing recorded file paths and never a generic ~/.kube default", async () => {
    // Project with NO kubeconfig and NO generated files left on disk -> omits removal clause and never mentions ~/.kube
    const noFiles = project("conflict-no-files");
    const op1 = await open(noFiles);
    try {
      await op1.allocate(allocation(noFiles, "cnf", 4360), claims("cnf", 4360), targets(noFiles));
      writeEnvAndLockfile(op1);
    } finally { op1.finish(); }
    rmSync(path.join(noFiles, ".localnet.env"));
    rmSync(path.join(noFiles, ".silo.lock"));
    const st1 = fs.statSync(noFiles, { bigint: true });
    // Simulate a 1.4.x record (no rootBirthtimeNs) across a device-number change
    const dbNoBirth = new Database(storePath);
    try {
      const row = dbNoBirth.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(op1.projectId)!;
      const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
      delete parsed.rootBirthtimeNs;
      dbNoBirth.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), op1.projectId);
    } finally { dbNoBirth.close(); }
    rewriteStoredDevice(String(st1.dev), String(st1.dev + 501n), op1.projectId);

    let msg1 = "";
    try { await open(noFiles); } catch (error) { msg1 = (error as Error).message; }
    expect(msg1).toContain("ROOT_CONFLICT");
    expect(msg1).not.toContain("~/.kube");
    expect(msg1).not.toContain("default kubeconfig");
    expect(msg1).not.toContain("save any edits you want to keep and remove");

    // Project WITH an existing external kubeconfig file -> prints that exact path, advises saving edits, never generic ~/.kube
    const withKube = project("conflict-with-kube");
    const kubeDir = path.join(base, "exact-kube-dir");
    mkdirSync(kubeDir, { recursive: true });
    const kubeTarget = prepareFileTarget(kubeDir, "silo-mycluster", "kubeconfig");
    const op2 = await open(withKube);
    try {
      await op2.allocate(allocation(withKube, "cwk", 4361), claims("cwk", 4361), [
        ...targets(withKube), { role: "kubeconfig", target: kubeTarget },
      ]);
      writeEnvAndLockfile(op2);
      op2.file("kubeconfig").publish("apiVersion: v1\n");
    } finally { op2.finish(); }
    rmSync(path.join(withKube, ".localnet.env"));
    rmSync(path.join(withKube, ".silo.lock"));
    // Simulate a replaced directory inode so samePathInodeConflict fires
    renameSync(withKube, `${withKube}-aside`);
    mkdirSync(withKube, { recursive: true });
    writeFileSync(path.join(withKube, "silo.toml"), 'version = 1\n[ports]\nAPP_PORT = 4361\n');

    let msg2 = "";
    try { await open(withKube); } catch (error) { msg2 = (error as Error).message; }
    expect(msg2).toContain("ROOT_CONFLICT");
    expect(msg2).toContain(`save any edits you want to keep and remove '${kubeTarget.path}' then`);
    expect(msg2).not.toContain("any default kubeconfig in ~/.kube");
  });
});

describe("missing and edited generated files (#111)", () => {
  const rewriteStoredDevice = (oldDev: string, newDev: string, projectId: string) => {
    const db = new Database(storePath);
    try {
      const p = db.query<{ physical_root: string }, [string]>("SELECT physical_root FROM projects WHERE id = ?").get(projectId)!;
      db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${newDev}/${p.physical_root.slice(oldDev.length + 1)}`, projectId);
      for (const f of db.query<{ generation: number; role: string; receipt: string }, [string]>("SELECT generation, role, receipt FROM files WHERE project_id = ?").all(projectId)) {
        const r = JSON.parse(f.receipt) as FileReceipt;
        if (r.target.parentDevice === oldDev) {
          r.target.parentDevice = newDev;
          r.target.key = `${newDev}/${r.target.key.slice(oldDev.length + 1)}`;
        }
        if (r.published?.identity.startsWith(`${oldDev}/`)) {
          r.published.identity = `${newDev}/${r.published.identity.slice(oldDev.length + 1)}`;
        }
        db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(r), projectId, f.generation, f.role);
      }
      for (const c of db.query<{ resource: string; generation: number }, [string]>("SELECT resource, generation FROM claims WHERE domain = 'file-target' AND project_id = ?").all(projectId)) {
        if (c.resource.startsWith(`${oldDev}/`)) {
          db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?")
            .run(`${newDev}/${c.resource.slice(oldDev.length + 1)}`, c.resource, projectId, c.generation);
        }
      }
    } finally { db.close(); }
  };

  const stripBirthTime = (projectId: string) => {
    const db = new Database(storePath);
    try {
      const row = db.query<{ snapshot: string }, [string]>("SELECT snapshot FROM allocations WHERE project_id = ?").get(projectId)!;
      const parsed = JSON.parse(row.snapshot) as Record<string, unknown>;
      delete parsed.rootBirthtimeNs;
      db.query("UPDATE allocations SET snapshot = ? WHERE project_id = ?").run(JSON.stringify(parsed), projectId);
    } finally { db.close(); }
  };

  test("deleted generated files can be republished, reallocated, and cleaned while verify stays strict and role-aware", async () => {
    const root = project("missing-files");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "mf", 4401), claims("mf", 4401), [
        ...targets(root), { role: "kubeconfig", target: prepareFileTarget(root, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      writeEnvAndLockfile(op);
      op.file("kubeconfig").publish("apiVersion: v1\n");
      const envPath = path.join(root, ".localnet.env");
      const lockPath = path.join(root, ".silo.lock");
      const kubePath = path.join(root, ".localnet/kubeconfig");

      rmSync(envPath);
      rmSync(lockPath);
      rmSync(kubePath);

      // Read-only verify stays strict, uses plain language, and distinguishes kubeconfig (up) from env/lock (env)
      let envVerifyMsg = "";
      try { op.file("env").verify(); } catch (error) { envVerifyMsg = (error as Error).message; }
      expect(envVerifyMsg).toContain("PATH_CHANGED");
      expect(envVerifyMsg).toContain("silo env");
      expect(envVerifyMsg).not.toMatch(/\b(receipt|unreceipted|claims)\b/i);

      let kubeVerifyMsg = "";
      try { op.file("kubeconfig").verify(); } catch (error) { kubeVerifyMsg = (error as Error).message; }
      expect(kubeVerifyMsg).toContain("PATH_CHANGED");
      expect(kubeVerifyMsg).toContain("silo up");
      expect(kubeVerifyMsg).not.toContain("Run silo env to recreate");

      // Dropping a missing kubeconfig role still refuses CLEANUP_REQUIRED without claiming the file "remains at" disk
      let dropMsg = "";
      try { await op.allocate(allocation(root, "mf", 4402), claims("mf", 4402), targets(root)); }
      catch (error) { dropMsg = (error as Error).message; }
      expect(dropMsg).toContain("CLEANUP_REQUIRED");
      expect(dropMsg).not.toContain("remains at");

      // Republish recreates env/lock cleanly
      writeEnvAndLockfile(op);
      expect(existsSync(envPath)).toBe(true);
      expect(existsSync(lockPath)).toBe(true);

      // Reallocate (env --force) while generated files are missing transfers them as unpublished
      rmSync(envPath);
      rmSync(lockPath);
      await op.allocate(allocation(root, "mf", 4402), claims("mf", 4402), [
        ...targets(root), { role: "kubeconfig", target: prepareFileTarget(root, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      expect(op.fileReceipt("env")?.published).toBeNull();
      expect(op.fileReceipt("lock")?.published).toBeNull();
      writeEnvAndLockfile(op);

      // Remove and retire succeed when generated files are already deleted
      rmSync(envPath);
      rmSync(lockPath);
      const proof = await op.prepareRetirement();
      op.file("env").remove();
      op.file("lock").remove();
      op.file("kubeconfig").remove();
      op.retire(proof);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { op.finish(); }
  });

  test("Finding 1: deleted output folders (build/.localnet.env and .localnet/kubeconfig) recover on same and changed st_dev, while replaced folders still refuse", async () => {
    const root = project("nested-deleted");
    const op = await open(root);
    let id = "";
    try {
      id = op.projectId;
      await op.allocate(allocation(root, "nd", 4410), claims("nd", 4410), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, "build/.localnet.env", "env") },
        { role: "kubeconfig", target: prepareFileTarget(root, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      writeEnvAndLockfile(op);
      // Leave kubeconfig unpublished (like after `silo env`), delete both folders and lockfile (`git clean -fdx`)
      rmSync(path.join(root, "build"), { recursive: true });
      rmSync(path.join(root, ".localnet"), { recursive: true });
      rmSync(path.join(root, ".silo.lock"));

      // Recover on unpublished missing-parent kubeconfig does not throw ENOENT or recreate .localnet/
      op.file("kubeconfig").recover();
      expect(existsSync(path.join(root, ".localnet"))).toBe(false);

      // Publish recreates build/ and rebinds the target atomically; .localnet/kubeconfig also rebinds on publish
      writeEnvAndLockfile(op);
      expect(existsSync(path.join(root, "build/.localnet.env"))).toBe(true);
      op.file("kubeconfig").publish("apiVersion: v1\n");
      expect(existsSync(path.join(root, ".localnet/kubeconfig"))).toBe(true);

      // Delete everything again + shift st_dev -> rootBirthtimeNs proves root, env & down --clean both succeed
      rmSync(path.join(root, "build"), { recursive: true });
      rmSync(path.join(root, ".localnet"), { recursive: true });
      rmSync(path.join(root, ".silo.lock"));
    } finally { op.finish(); }

    const st = fs.statSync(root, { bigint: true });
    rewriteStoredDevice(String(st.dev), String(st.dev + 77n), id);
    expect(ProjectOperation.inspect(root, storePath)?.projectId).toBe(id);

    const rec = await open(root);
    try {
      writeEnvAndLockfile(rec);
      expect(existsSync(path.join(root, "build/.localnet.env"))).toBe(true);
      expect(existsSync(path.join(root, ".silo.lock"))).toBe(true);

      // Delete build/ and .localnet/ again -> remove() & retire() succeed WITHOUT recreating missing dirs
      rmSync(path.join(root, "build"), { recursive: true });
      rmSync(path.join(root, ".silo.lock"));
      const proof = await rec.prepareRetirement();
      rec.file("env").remove();
      rec.file("kubeconfig").remove();
      rec.file("lock").remove();
      rec.retire(proof);
      expect(existsSync(path.join(root, "build"))).toBe(false);
      expect(existsSync(path.join(root, ".localnet"))).toBe(false);
      expect(ProjectOperation.inspect(root, storePath)).toBeNull();
    } finally { rec.finish(); }
  });

  test("Finding 2: modern record with recorded Docker resources or unfinished launch recovers after git clean + st_dev change; 1.4.x record stays refused with working steps", async () => {
    const modern = project("modern-resources");
    const opM = await open(modern);
    let idM = "";
    try {
      idM = opM.projectId;
      await opM.allocate(allocation(modern, "mr", 4411), claims("mr", 4411), targets(modern));
      writeEnvAndLockfile(opM);
      // Record a retained Docker resource (e.g. from Compose/k3d) and an unfinished granted launch in the database
      const cid = "a".repeat(64);
      const createdAt = "2026-01-01T00:00:00Z";
      const db = new Database(storePath);
      try {
        const res = { kind: "container", source: "compose", name: "mr-web", id: cid, createdAt, labels: { "io.silo.project": idM }, anonymousVolumes: [] };
        const receiptKey = JSON.stringify(["container", cid, createdAt]);
        db.query("INSERT INTO resources (project_id, generation, kind, name, id, created_at, receipt_key, receipt, deleted) VALUES (?, 1, 'container', 'mr-web', ?, ?, ?, ?, 0)")
          .run(idM, cid, createdAt, receiptKey, JSON.stringify(res));
        const launch = { id: "launch-mr-1", kind: "tilt-up", command: ["tilt", "up"], effect: "workload", phase: "granted", supervisorPid: 999991, supervisorIdentity: "dead", leaderPid: 999992, groupId: 999992, exitCode: null, terminal: false, reconciled: false };
        db.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)")
          .run(idM, launch.id, JSON.stringify(launch));
      } finally { db.close(); }
    } finally { opM.finish(); }

    rmSync(path.join(modern, ".localnet.env"));
    rmSync(path.join(modern, ".silo.lock"));
    const stM = fs.statSync(modern, { bigint: true });
    rewriteStoredDevice(String(stM.dev), String(stM.dev + 81n), idM);

    // Modern record proves root via rootBirthtimeNs even with recorded Docker resources and unfinished launch
    expect(ProjectOperation.inspect(modern, storePath)?.projectId).toBe(idM);
    const recM = await open(modern);
    try {
      expect(recM.resources()).toHaveLength(1);
      expect(recM.launches()).toHaveLength(1);
      recM.file("env").recover();
      recM.file("lock").recover();
      expect(recM.fileReceipt("env")?.published).toBeNull();
    } finally { recM.finish(); }

    // 1.4.x record (no rootBirthtimeNs) with all files deleted stays refused on BOTH changed and same st_dev
    const legacy = project("legacy-all-gone");
    const opL = await open(legacy);
    let idL = "";
    try {
      idL = opL.projectId;
      await opL.allocate(allocation(legacy, "lg", 4412), claims("lg", 4412), targets(legacy));
      writeEnvAndLockfile(opL);
    } finally { opL.finish(); }
    stripBirthTime(idL);
    rmSync(path.join(legacy, ".localnet.env"));
    rmSync(path.join(legacy, ".silo.lock"));

    // Same st_dev, 1.4.x record, no intact file -> inspect works (Rule 1), clearing receipt refuses ROOT_CONFLICT with working steps
    expect(ProjectOperation.inspect(legacy, storePath)?.projectId).toBe(idL);
    const sameDevOp = await open(legacy);
    let sameDevMsg = "";
    try {
      try { sameDevOp.file("env").publish("new\n"); } catch (error) { sameDevMsg = (error as Error).message; }
    } finally { sameDevOp.finish(); }
    expect(sameDevMsg).toContain("ROOT_CONFLICT");
    expect(sameDevMsg).toContain(`silo release ${idL}`);
    expect(sameDevMsg).not.toContain("Only if the original directory was permanently deleted");
    expect(sameDevMsg).not.toContain("any default kubeconfig in ~/.kube");

    // Changed st_dev, 1.4.x record, no intact file -> stays refused
    const stL = fs.statSync(legacy, { bigint: true });
    rewriteStoredDevice(String(stL.dev), String(stL.dev + 82n), idL);
    await expect(open(legacy)).rejects.toThrow(new RegExp(`ROOT_CONFLICT.*silo release ${idL}`, "s"));
  });

  test("Finding 4: another directory with the SAME st_dev and SAME inode is refused and leaves the original project untouched", async () => {
    const volA = project("same-dev-vol-a");
    await Bun.sleep(5);
    const volB = project("same-dev-vol-b");
    writeFileSync(path.join(volB, "silo.toml"), readFileSync(path.join(volA, "silo.toml")));

    const opA = await open(volA);
    let idA = "";
    try {
      idA = opA.projectId;
      await opA.allocate(allocation(volA, "sva", 4413), claims("sva", 4413), targets(volA));
      writeEnvAndLockfile(opA);
    } finally { opA.finish(); }

    const aReal = fs.realpathSync(volA);
    const aSt = fs.statSync(aReal, { bigint: true });
    const bSt = fs.statSync(volB, { bigint: true });
    expect(bSt.birthtimeNs).not.toBe(aSt.birthtimeNs);

    // Mount volB at volA's path with the EXACT SAME dev and ino (different birthtimeNs, no generated files)
    const aAside = `${volA}-ejected`;
    renameSync(volA, aAside);
    renameSync(volB, volA);

    const realStatSync = fs.statSync;
    const sameDevSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === aReal && typeof res === "object" && "dev" in res && "ino" in res) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: aSt.dev, ino: aSt.ino });
      }
      return res;
    }) as typeof fs.statSync);
    try {
      expect(() => ProjectOperation.inspect(volA, storePath)).toThrow("ROOT_CONFLICT");
      await expect(open(volA)).rejects.toThrow("ROOT_CONFLICT");
      expect(existsSync(path.join(volA, ".localnet.env"))).toBe(false);
    } finally { sameDevSpy.mockRestore(); }

    // Bring volA back -> its receipts, ports, and files are completely intact
    renameSync(volA, volB);
    renameSync(aAside, volA);
    const aBack = await open(volA);
    try {
      expect(aBack.projectId).toBe(idA);
      aBack.file("env").verify();
      aBack.file("lock").verify();
      aBack.file("env").remove();
      aBack.file("lock").remove();
      await retire(aBack);
    } finally { aBack.finish(); }
  });

  test("Finding 5: swapping a sub-mountpoint output folder to another empty disk refuses without clearing or writing", async () => {
    const root = project("submount-swap");
    const op = await open(root);
    let id = "";
    try {
      id = op.projectId;
      await op.allocate(allocation(root, "sm", 4414), claims("sm", 4414), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, "out/.localnet.env", "env") },
      ]);
      writeEnvAndLockfile(op);
    } finally { op.finish(); }

    const outDir = fs.realpathSync(path.join(root, "out"));
    const rootSt = fs.statSync(root, { bigint: true });
    const fakeDiskA = rootSt.dev + 300n;
    const fakeDiskB = rootSt.dev + 301n;

    // Record out/ as a separate sub-mountpoint volume (fakeDiskA)
    const db = new Database(storePath);
    try {
      const f = db.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(id)!;
      const r = JSON.parse(f.receipt) as FileReceipt;
      const oldKey = r.target.key;
      r.target.parentDevice = String(fakeDiskA);
      r.target.key = `${fakeDiskA}/${r.target.parentInode}/.localnet.env`;
      r.published!.identity = `${fakeDiskA}/${r.published!.identity.split("/")[1]}`;
      db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), id);
      db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(r.target.key, oldKey, id);
    } finally { db.close(); }

    // Swap disk A for empty disk B (different device fakeDiskB, same inode, file absent)
    rmSync(path.join(outDir, ".localnet.env"));
    const realStatSync = fs.statSync;
    const diskBSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === outDir && typeof res === "object" && "dev" in res) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeDiskB });
      }
      return res;
    }) as typeof fs.statSync);
    try {
      const swapped = await open(root);
      try {
        expect(() => swapped.file("env").publish("must not write to disk B\n")).toThrow("PATH_CHANGED");
        expect(() => swapped.file("env").remove()).toThrow("PATH_CHANGED");
        expect(existsSync(path.join(outDir, ".localnet.env"))).toBe(false);
        expect(swapped.fileReceipt("env")?.target.parentDevice).toBe(String(fakeDiskA));
      } finally { swapped.finish(); }
    } finally { diskBSpy.mockRestore(); }

    // Also test same-device swap (fakeDiskA reused on empty disk B): still refuses because root's birth time does not prove sub-mountpoint volume
    const sameDiskSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === outDir && typeof res === "object" && "dev" in res) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeDiskA });
      }
      return res;
    }) as typeof fs.statSync);
    try {
      const sameDisk = await open(root);
      try {
        expect(() => sameDisk.file("env").publish("must not write\n")).toThrow("PATH_CHANGED");
        expect(() => sameDisk.file("env").remove()).toThrow("PATH_CHANGED");
        expect(existsSync(path.join(outDir, ".localnet.env"))).toBe(false);
      } finally { sameDisk.finish(); }
    } finally { sameDiskSpy.mockRestore(); }
  });

  test("Finding 6: foreign file appearing just before exclusive publish is never overwritten, and two-link recovery handles crash cleanly", async () => {
    const root = project("exclusive-publish");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "ep", 4415), claims("ep", 4415), targets(root));
      const envPath = path.join(root, ".localnet.env");

      // Race: foreign file appears right before linkSync executes on first/absent publish
      const realLinkSync = fs.linkSync;
      let raced = false;
      const raceSpy = spyOn(fs, "linkSync").mockImplementation((existingPath, newPath) => {
        if (!raced && String(newPath) === envPath) {
          raced = true;
          writeFileSync(envPath, "USER_RESTORED=1\n");
        }
        return realLinkSync(existingPath, newPath);
      });
      try {
        let raceMsg = "";
        try { op.file("env").publish("silo generated\n"); }
        catch (error) { raceMsg = (error as Error).message; }
        expect(raced).toBe(true);
        expect(raceMsg).toContain("PATH_CHANGED");
        expect(raceMsg).toContain(envPath);
        expect(readFileSync(envPath, "utf8")).toBe("USER_RESTORED=1\n");
      } finally { raceSpy.mockRestore(); }

      // Once user removes the restored file, the pending publish completes cleanly and reports changed=true
      rmSync(envPath);
      expect(op.file("env").publish("silo generated\n")).toBe(true);
      expect(readFileSync(envPath, "utf8")).toBe("silo generated\n");
      expect(op.fileReceipt("env")?.pending).toBeNull();

      // Crash between linkSync and unlinkSync(temporary) leaves a two-link pair -> recover() completes unlink
      rmSync(envPath);
      op.file("env").recover();
      const tempPath = path.join(root, ".silo-twolink.tmp");
      writeFileSync(tempPath, "two-link content\n");
      const tempId = fileIdentity(tempPath)!;
      injectReceipt(op, {
        ...op.fileReceipt("env")!,
        published: null,
        pending: { action: "publish", temporary: tempPath, identity: tempId, hash: digest("two-link content\n") },
      });
      linkSync(tempPath, envPath);
      expect(fs.lstatSync(envPath).nlink).toBe(2);
      op.file("env").recover();
      expect(existsSync(tempPath)).toBe(false);
      expect(fs.lstatSync(envPath).nlink).toBe(1);
      expect(readFileSync(envPath, "utf8")).toBe("two-link content\n");
      expect(op.fileReceipt("env")?.pending).toBeNull();

      // A third hardlink (nlink === 3) refuses with PATH_CONFLICT
      rmSync(envPath);
      op.file("env").recover();
      const tempPath3 = path.join(root, ".silo-threelink.tmp");
      writeFileSync(tempPath3, "three-link\n");
      const tempId3 = fileIdentity(tempPath3)!;
      injectReceipt(op, {
        ...op.fileReceipt("env")!,
        published: null,
        pending: { action: "publish", temporary: tempPath3, identity: tempId3, hash: digest("three-link\n") },
      });
      linkSync(tempPath3, envPath);
      linkSync(envPath, path.join(root, "extra-link"));
      expect(() => op.file("env").recover()).toThrow("PATH_CONFLICT");
    } finally { op.finish(); }
  });

  test("edited, copied, or foreign generated files refuse without data loss and interrupted-write errors name the temporary path", async () => {
    const root = project("edited-and-temp");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "et", 4416), claims("et", 4416), targets(root));
      writeEnvAndLockfile(op);
      const envPath = path.join(root, ".localnet.env");
      const original = readFileSync(envPath, "utf8");

      // In-place edit refuses without losing user text
      writeFileSync(envPath, original + "MY_FLAG=1\n");
      let editErr = "";
      try { op.file("env").publish(original); } catch (error) { editErr = (error as Error).message; }
      expect(editErr).toContain("PATH_CHANGED");
      expect(editErr).toContain("silo env");
      expect(editErr).toContain("silo down --clean");
      expect(editErr).not.toMatch(/\b(receipt|unreceipted|claims)\b/i);
      expect(readFileSync(envPath, "utf8")).toContain("MY_FLAG=1");

      // Distinct-inode byte-for-byte copy refuses
      const copyTmp = path.join(root, "copy.env");
      writeFileSync(copyTmp, original);
      rmSync(envPath);
      renameSync(copyTmp, envPath);
      expect(() => op.file("env").publish(original)).toThrow("PATH_CHANGED");
      expect(() => op.file("env").remove()).toThrow("PATH_CHANGED");

      // Interrupted publish with foreign temp file names the exact temporary file path
      rmSync(envPath);
      op.file("env").recover();
      const badTemp = path.join(root, ".silo-bad-temp.tmp");
      writeFileSync(badTemp, "temp-v1\n");
      const badId = fileIdentity(badTemp)!;
      injectReceipt(op, { ...op.fileReceipt("env")!, pending: { action: "publish", temporary: badTemp, identity: badId, hash: digest("temp-v1\n") } });
      writeFileSync(badTemp, "tampered-temp\n");
      let tempErr = "";
      try { op.file("env").recover(); } catch (error) { tempErr = (error as Error).message; }
      expect(tempErr).toContain("PATH_CHANGED");
      expect(tempErr).toContain(badTemp);
      expect(tempErr).not.toMatch(/\b(receipt|unreceipted|claims)\b/i);
    } finally { op.finish(); }
  });

  test("B1: unpublished out-of-root kubeconfig rebinds when both project disk and home disk change st_dev", async () => {
    const root = project("b1-ext-k3d");
    const fakeKubeDir = path.join(base, "b1-home-kube");
    mkdirSync(fakeKubeDir, { recursive: true });
    const kubeTarget = prepareFileTarget(fakeKubeDir, "silo-b1", "kubeconfig");
    const op = await open(root);
    let id = "";
    try {
      id = op.projectId;
      await op.allocate(allocation(root, "b1", 4420), claims("b1", 4420), [
        ...targets(root), { role: "kubeconfig", target: kubeTarget },
      ]);
      writeEnvAndLockfile(op);
      // kubeconfig stays unpublished (published: null), as after `silo env` before `silo up`
      expect(op.fileReceipt("kubeconfig")?.published).toBeNull();
    } finally { op.finish(); }

    const st = fs.statSync(root, { bigint: true });
    const oldDev = String(st.dev);
    const fakeRootDev = String(st.dev + 901n);
    const fakeHomeDev = String(st.dev + 902n);
    const db = new Database(storePath);
    try {
      db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${fakeRootDev}/${st.ino}`, id);
      for (const f of db.query<{ role: string; receipt: string }, [string]>("SELECT role, receipt FROM files WHERE project_id = ?").all(id)) {
        const r = JSON.parse(f.receipt) as FileReceipt;
        const dev = f.role === "kubeconfig" ? fakeHomeDev : fakeRootDev;
        const oldKey = r.target.key;
        r.target.parentDevice = dev;
        r.target.key = r.target.key.replace(`${oldDev}/`, `${dev}/`);
        if (r.published?.identity.startsWith(`${oldDev}/`)) r.published.identity = r.published.identity.replace(`${oldDev}/`, `${dev}/`);
        db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = ?").run(JSON.stringify(r), id, f.role);
        db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND project_id = ? AND resource = ?").run(r.target.key, id, oldKey);
      }
    } finally { db.close(); }

    const rec = await open(root);
    try {
      expect(rec.fileReceipt("kubeconfig")?.target.parentDevice).toBe(oldDev);
      rec.file("kubeconfig").recover();
      rec.file("kubeconfig").publish("apiVersion: v1\n");
      expect(existsSync(kubeTarget.path)).toBe(true);
      const proof = await rec.prepareRetirement();
      rec.file("env").remove();
      rec.file("lock").remove();
      rec.file("kubeconfig").remove();
      rec.retire(proof);
    } finally { rec.finish(); }
  });

  test("B2: shared folder recreated with a new inode (by env or another tool) rebinds all roles, while a foreign file inside still refuses", async () => {
    const root = project("b2-shared-dir");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "b2", 4421), claims("b2", 4421), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, ".localnet/.localnet.env", "env") },
        { role: "kubeconfig", target: prepareFileTarget(root, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      writeEnvAndLockfile(op);
      const sharedDir = path.join(root, ".localnet");
      const oldIno = fs.statSync(sharedDir, { bigint: true }).ino;

      // Move old folder aside so recreating .localnet gets a guaranteed distinct inode on ext4
      renameSync(sharedDir, path.join(root, ".localnet-hold-inode"));
      rmSync(path.join(root, ".silo.lock"));

      // env recreates .localnet -> must rebind BOTH env and kubeconfig
      writeEnvAndLockfile(op);
      const newIno = fs.statSync(sharedDir, { bigint: true }).ino;
      expect(newIno).not.toBe(oldIno);
      expect(op.fileReceipt("kubeconfig")?.target.parentInode).toBe(String(newIno));
      op.file("kubeconfig").recover();
      op.file("kubeconfig").publish("apiVersion: v1\n");

      // Another tool deletes and recreates .localnet empty (guaranteed distinct inode)
      renameSync(sharedDir, path.join(root, ".localnet-hold-inode-2"));
      mkdirSync(sharedDir);
      const thirdIno = fs.statSync(sharedDir, { bigint: true }).ino;
      expect(thirdIno).not.toBe(newIno);
    } finally { op.finish(); }

    // Reopening rebinds every empty role sharing the recreated folder
    const rec = await open(root);
    try {
      writeEnvAndLockfile(rec);
      rec.file("kubeconfig").publish("apiVersion: v1\n");
      // Recreating the folder WITH a foreign file at target still refuses PATH_CHANGED
      renameSync(path.join(root, ".localnet"), path.join(root, ".localnet-hold-inode-3"));
      mkdirSync(path.join(root, ".localnet"));
      writeFileSync(path.join(root, ".localnet/.localnet.env"), "FOREIGN=1\n");
      expect(() => rec.file("env").remove()).toThrow("PATH_CHANGED");
      expect(readFileSync(path.join(root, ".localnet/.localnet.env"), "utf8")).toBe("FOREIGN=1\n");
    } finally { rec.finish(); }
  });

  test("B3 & B4: 1.4.x record keeps read-only inspect on same st_dev, and uncompleted launch refuses ROOT_CONFLICT without offering release", async () => {
    const root = project("b3-legacy-launch");
    const op = await open(root);
    let id = "";
    try {
      id = op.projectId;
      await op.allocate(allocation(root, "b3", 4422), claims("b3", 4422), targets(root));
      writeEnvAndLockfile(op);
      const db = new Database(storePath);
      try {
        const launch = { id: "l-b3-open", kind: "tilt-up", command: ["tilt", "up"], effect: "workload", phase: "granted", supervisorPid: 999921, supervisorIdentity: "dead", leaderPid: 999922, groupId: 999922, exitCode: null, terminal: false, reconciled: false };
        db.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)").run(id, launch.id, JSON.stringify(launch));
      } finally { db.close(); }
    } finally { op.finish(); }
    stripBirthTime(id);
    rmSync(path.join(root, ".localnet.env"));
    rmSync(path.join(root, ".silo.lock"));

    // Rule 1: read-only inspect on same st_dev still works for 1.4.x record (as on 9041cad)
    expect(ProjectOperation.inspect(root, storePath)?.projectId).toBe(id);

    // After st_dev change, ROOT_CONFLICT must name the uncompleted launch and must NOT offer `silo release`
    const st = fs.statSync(root, { bigint: true });
    rewriteStoredDevice(String(st.dev), String(st.dev + 911n), id);
    let msg = "";
    try { await open(root); } catch (error) { msg = (error as Error).message; }
    expect(msg).toContain("ROOT_CONFLICT");
    expect(msg).toContain("tilt-up/l-b3-open");
    expect(msg).not.toContain(`run silo release ${id}`);
  });

  test("B5: filesystem without hard links publishes by rename, keeps a file that appeared first, and clean discards pending temp", async () => {
    const root = project("b5-exfat");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "b5", 4423), claims("b5", 4423), targets(root));
      const envPath = path.join(root, ".localnet.env");

      const enotsupSpy = spyOn(fs, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("Operation not supported"), { code: "ENOTSUP" });
      });
      try {
        expect(op.file("env").publish("exfat-bytes\n")).toBe(true);
        expect(readFileSync(envPath, "utf8")).toBe("exfat-bytes\n");
        expect(op.fileReceipt("env")?.pending).toBeNull();

        // A foreign file that appears before the fallback must NOT be overwritten
        rmSync(envPath);
        op.file("env").recover();
        enotsupSpy.mockImplementationOnce(() => {
          writeFileSync(envPath, "RACING_FOREIGN=1\n");
          throw Object.assign(new Error("Operation not supported"), { code: "ENOTSUP" });
        });
        expect(() => op.file("env").publish("must not overwrite\n")).toThrow("PATH_CHANGED");
        expect(readFileSync(envPath, "utf8")).toBe("RACING_FOREIGN=1\n");

        // Pending temp discarded directly on remove(clean) without calling linkSync
        rmSync(envPath);
        const pendingRec = op.fileReceipt("env")?.pending;
        const pendingTmp = pendingRec?.action === "publish" ? pendingRec.temporary : "";
        expect(pendingTmp).not.toBe("");
        expect(existsSync(pendingTmp)).toBe(true);
        op.file("env").recover(true);
        expect(existsSync(pendingTmp)).toBe(false);
        expect(existsSync(envPath)).toBe(false);
        expect(op.fileReceipt("env")?.pending).toBeNull();
      } finally { enotsupSpy.mockRestore(); }
    } finally { op.finish(); }
  });

  test("B6: a file deleted on another attached disk refuses, and the text offers neither removal nor release", async () => {
    const root = project("b6-submount-msg");
    const op = await open(root);
    let id = "";
    try {
      id = op.projectId;
      await op.allocate(allocation(root, "b6", 4424), claims("b6", 4424), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, "out/.localnet.env", "env") },
      ]);
      writeEnvAndLockfile(op);
    } finally { op.finish(); }

    const outDir = fs.realpathSync(path.join(root, "out"));
    const rootSt = fs.statSync(root, { bigint: true });
    const fakeSubDev = rootSt.dev + 950n;
    const db = new Database(storePath);
    try {
      const f = db.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(id)!;
      const r = JSON.parse(f.receipt) as FileReceipt;
      const oldKey = r.target.key;
      r.target.parentDevice = String(fakeSubDev);
      r.target.key = `${fakeSubDev}/${r.target.parentInode}/.localnet.env`;
      r.published!.identity = `${fakeSubDev}/${r.published!.identity.split("/")[1]}`;
      db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), id);
      db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(r.target.key, oldKey, id);
    } finally { db.close(); }

    rmSync(path.join(outDir, ".localnet.env"));
    const realStatSync = fs.statSync;
    const subSpy = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === outDir && typeof res === "object" && "dev" in res) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeSubDev });
      }
      return res;
    }) as typeof fs.statSync);
    try {
      const reopened = await open(root);
      try {
        let msg = "";
        try { reopened.file("env").publish("retry\n"); } catch (error) { msg = (error as Error).message; }
        expect(msg).toContain("PATH_CHANGED");
        expect(msg).toContain("cannot tell a deleted file from a missing disk");
        expect(msg).not.toMatch(/\bremove\b|unmount|silo release/i);
        expect(() => reopened.file("env").remove()).toThrow("PATH_CHANGED");
        expect(reopened.fileReceipt("env")?.published).not.toBeNull();
      } finally { reopened.finish(); }
    } finally { subSpy.mockRestore(); }
  });

  test("Audit regressions: 1.4.x mid-clean missing unpublished dir, missing ~/.kube, Row 8 foreign file on --force, Row 18/19 sub-mountpoint, prepareTarget no-mkdir, release delete launch", async () => {
    // Defect 1 (Row 14): 1.4.x record, .localnet.env intact, unpublished .localnet/kubeconfig with .localnet/ deleted -> clean retires
    const d1 = project("audit-d1-legacy-clean");
    const op1 = await open(d1);
    let id1 = "";
    try {
      id1 = op1.projectId;
      await op1.allocate(allocation(d1, "d1", 4430), claims("d1", 4430), [
        ...targets(d1),
        { role: "kubeconfig", target: prepareFileTarget(d1, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      writeEnvAndLockfile(op1);
    } finally { op1.finish(); }
    stripBirthTime(id1);
    rmSync(path.join(d1, ".localnet"), { recursive: true });
    rmSync(path.join(d1, ".silo.lock"));
    const clean1 = await open(d1);
    try {
      const proof = await clean1.prepareRetirement();
      clean1.file("env").remove();
      clean1.file("kubeconfig").remove();
      clean1.file("lock").remove();
      clean1.retire(proof);
      expect(ProjectOperation.inspect(d1, storePath)).toBeNull();
    } finally { clean1.finish(); }

    // Defect 2 (Row 17): unpublished ~/.kube/<cluster> when ~/.kube itself is missing -> remove() skips without mkdir, publish() recreates
    const d2 = project("audit-d2-missing-kube");
    const kubeHome = path.join(base, "audit-d2-home");
    mkdirSync(path.join(kubeHome, ".kube"), { recursive: true });
    const kubeTarget = prepareFileTarget(kubeHome, ".kube/silo-d2", "kubeconfig");
    const op2 = await open(d2);
    try {
      await op2.allocate(allocation(d2, "d2", 4431), claims("d2", 4431), [
        ...targets(d2), { role: "kubeconfig", target: kubeTarget },
      ]);
      writeEnvAndLockfile(op2);
      rmSync(path.join(kubeHome, ".kube"), { recursive: true });
      op2.file("kubeconfig").recover(true);
      expect(existsSync(path.join(kubeHome, ".kube"))).toBe(false);
      op2.file("kubeconfig").publish("apiVersion: v1\n");
      expect(existsSync(kubeTarget.path)).toBe(true);
    } finally { op2.finish(); }

    // Defect 3 (Row 8): recreated nested folder WITH foreign file at target -> both recover() and allocate(--force) throw PATH_CHANGED with steps
    const d3 = project("audit-d3-foreign-in-recreated");
    const op3 = await open(d3);
    try {
      await op3.allocate(allocation(d3, "d3", 4432), claims("d3", 4432), [
        ...targets(d3).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(d3, "out/.localnet.env", "env") },
      ]);
      writeEnvAndLockfile(op3);
      renameSync(path.join(d3, "out"), path.join(d3, "out-saved"));
      mkdirSync(path.join(d3, "out"));
      writeFileSync(path.join(d3, "out/.localnet.env"), "FOREIGN=1\n");
      let recMsg = "";
      try { op3.file("env").remove(); } catch (e) { recMsg = (e as Error).message; }
      expect(recMsg).toContain("PATH_CHANGED");
      expect(recMsg).toContain("Save any edits");
      let forceMsg = "";
      try {
        await op3.allocate(allocation(d3, "d3", 4433), claims("d3", 4433), [
          ...targets(d3).filter(t => t.role !== "env"),
          { role: "env", target: prepareFileTarget(d3, "out/.localnet.env", "env") },
        ]);
      } catch (e) { forceMsg = (e as Error).message; }
      expect(forceMsg).toContain("PATH_CHANGED");
      expect(forceMsg).toContain("Save any edits");
    } finally { op3.finish(); }

    // Defect 4 & 5 (Row 18 & Row 19): sub-mountpoint intact + lock deleted + root st_dev changed succeeds; sub-mountpoint deleted + lock deleted refuses
    const d4 = project("audit-d4-submount");
    const op4 = await open(d4);
    let id4 = "";
    try {
      id4 = op4.projectId;
      await op4.allocate(allocation(d4, "d4", 4434), claims("d4", 4434), [
        ...targets(d4).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(d4, "out/.localnet.env", "env") },
      ]);
      writeEnvAndLockfile(op4);
    } finally { op4.finish(); }
    const out4 = fs.realpathSync(path.join(d4, "out"));
    const root4St = fs.statSync(d4, { bigint: true });
    const fakeSub4 = root4St.dev + 960n;
    const fakeSub4B = root4St.dev + 961n;
    const db4 = new Database(storePath);
    try {
      const f = db4.query<{ receipt: string }, [string]>("SELECT receipt FROM files WHERE project_id = ? AND role = 'env'").get(id4)!;
      const r = JSON.parse(f.receipt) as FileReceipt;
      const oldKey = r.target.key;
      r.target.parentDevice = String(fakeSub4);
      r.target.key = `${fakeSub4}/${r.target.parentInode}/.localnet.env`;
      r.published!.identity = `${fakeSub4}/${r.published!.identity.split("/")[1]}`;
      db4.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = 'env'").run(JSON.stringify(r), id4);
      db4.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(r.target.key, oldKey, id4);
    } finally { db4.close(); }
    rmSync(path.join(d4, ".silo.lock"));
    rewriteStoredDevice(String(root4St.dev), String(root4St.dev + 962n), id4);
    const realStat4 = fs.statSync;
    const realLstat4 = fs.lstatSync;
    const statSpy4 = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStat4(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === out4 && typeof res === "object" && "dev" in res) return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeSub4 });
      return res;
    }) as typeof fs.statSync);
    const lstatSpy4 = spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realLstat4(p, opts as Parameters<typeof fs.lstatSync>[1]);
      if (String(p) === path.join(out4, ".localnet.env") && typeof res === "object" && "dev" in res) return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeSub4 });
      return res;
    }) as typeof fs.lstatSync);
    try {
      // Row 18: sub-mountpoint intact + lock deleted + root st_dev changed -> root proves via birthtimeNs, sub-mountpoint intact
      expect(ProjectOperation.inspect(d4, storePath)?.projectId).toBe(id4);
      // Row 19: delete sub-mountpoint file too -> still PATH_CHANGED (not ROOT_CONFLICT!)
      rmSync(path.join(out4, ".localnet.env"));
      const op4b = await open(d4);
      try {
        let msg = "";
        try { op4b.file("env").publish("x\n"); } catch (e) { msg = (e as Error).message; }
        expect(msg).toContain("PATH_CHANGED");
        expect(msg).toContain("cannot tell a deleted file from a missing disk");
      } finally { op4b.finish(); }
    } finally { statSpy4.mockRestore(); lstatSpy4.mockRestore(); }
    // Row 19 swapped empty disk B (different st_dev fakeSub4B) -> PATH_CHANGED
    const swapSpy4 = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStat4(p, opts as Parameters<typeof fs.statSync>[1]);
      if (String(p) === out4 && typeof res === "object" && "dev" in res) return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: fakeSub4B });
      return res;
    }) as typeof fs.statSync);
    try {
      const op4c = await open(d4);
      try {
        let msg = "";
        try { op4c.file("env").remove(); } catch (e) { msg = (e as Error).message; }
        expect(msg).toContain("PATH_CHANGED");
        expect(msg).toContain("cannot tell a deleted file from a missing disk");
      } finally { op4c.finish(); }
    } finally { swapSpy4.mockRestore(); }

    // Defect 6 (Row 15): prepareTarget refuses 1.4.x missing dir BEFORE mkdirSync
    const d6 = project("audit-d6-no-mkdir");
    const op6 = await open(d6);
    let id6 = "";
    try {
      id6 = op6.projectId;
      await op6.allocate(allocation(d6, "d6", 4435), claims("d6", 4435), [
        ...targets(d6).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(d6, "build/.localnet.env", "env") },
      ]);
      writeEnvAndLockfile(op6);
    } finally { op6.finish(); }
    stripBirthTime(id6);
    renameSync(path.join(d6, "build"), path.join(d6, "build-aside"));
    rmSync(path.join(d6, ".silo.lock"));
    const op6b = await open(d6);
    try {
      expect(() => op6b.prepareTarget(d6, "build/.localnet.env", "env")).toThrow("ROOT_CONFLICT");
      expect(existsSync(path.join(d6, "build"))).toBe(false);
    } finally { op6b.finish(); }

    // Defect 7 (Row 24): samePathLegacyNoSnapshotConflict with uncompleted launch withholds release
    const d7 = project("audit-d7-legacy-uncompleted");
    const op7 = await open(d7);
    let id7 = "";
    try {
      id7 = op7.projectId;
      await op7.allocate(allocation(d7, "d7", 4436), claims("d7", 4436), targets(d7));
      const db7 = new Database(storePath);
      try {
        const launch = { id: "l-d7-open", kind: "tilt-up", command: ["tilt", "up"], effect: "workload", phase: "granted", supervisorPid: 999931, supervisorIdentity: "dead", leaderPid: 999932, groupId: 999932, exitCode: null, terminal: false, reconciled: false };
        db7.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, 1, ?, ?)").run(id7, launch.id, JSON.stringify(launch));
      } finally { db7.close(); }
    } finally { op7.finish(); }
    stripBirthTime(id7);
    const st7 = fs.statSync(d7, { bigint: true });
    rewriteStoredDevice(String(st7.dev), String(st7.dev + 970n), id7);
    let msg7 = "";
    try { await open(d7); } catch (e) { msg7 = (e as Error).message; }
    expect(msg7).toContain("ROOT_CONFLICT");
    expect(msg7).toContain("tilt-up/l-d7-open");
    expect(msg7).not.toContain(`run silo release ${id7}`);

    // Parked-peer normalization: a parked modern root (stale:<id>:<origDev>) with deleted in-root files still recovers via rootBirthtimeNs
    const d8 = project("audit-d8-parked-deleted");
    const op8 = await open(d8);
    let id8 = "";
    try {
      id8 = op8.projectId;
      await op8.allocate(allocation(d8, "d8", 4437), claims("d8", 4437), targets(d8));
      writeEnvAndLockfile(op8);
    } finally { op8.finish(); }
    const st8 = fs.statSync(d8, { bigint: true });
    const db8 = new Database(storePath);
    try {
      db8.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`stale:${id8}:${st8.dev + 980n}/${st8.ino}`, id8);
      for (const f of db8.query<{ role: string; receipt: string }, [string]>("SELECT role, receipt FROM files WHERE project_id = ?").all(id8)) {
        const r = JSON.parse(f.receipt) as FileReceipt;
        const oldKey = r.target.key;
        r.target.parentDevice = String(st8.dev + 980n);
        r.target.key = `${st8.dev + 980n}/${r.target.parentInode}/${path.basename(r.target.path).toLowerCase()}`;
        db8.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = ?").run(JSON.stringify(r), id8, f.role);
        db8.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(r.target.key, oldKey, id8);
      }
    } finally { db8.close(); }
    rmSync(path.join(d8, ".localnet.env"));
    rmSync(path.join(d8, ".silo.lock"));
    const op8b = await open(d8);
    try {
      writeEnvAndLockfile(op8b);
      expect(existsSync(path.join(d8, ".localnet.env"))).toBe(true);
    } finally { op8b.finish(); }
  });

  /** Moves one role's record, with its claim, to another device number or folder inode, as an earlier boot or a peer left it. */
  const rewriteRecord = (projectId: string, role: string, device: string, inode?: string) => {
    const db = new Database(storePath);
    try {
      const row = db.query<{ receipt: string }, [string, string]>("SELECT receipt FROM files WHERE project_id = ? AND role = ?").get(projectId, role)!;
      const r = JSON.parse(row.receipt) as FileReceipt;
      const oldKey = r.target.key;
      r.target.parentDevice = device;
      r.target.parentInode = inode ?? r.target.parentInode;
      r.target.key = `${device}/${r.target.parentInode}/${path.basename(r.target.path).toLowerCase()}`;
      if (r.published) r.published.identity = `${device}/${r.published.identity.split("/")[1]}`;
      db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND role = ?").run(JSON.stringify(r), projectId, role);
      db.query("UPDATE claims SET resource = ? WHERE domain = 'file-target' AND resource = ? AND project_id = ?").run(r.target.key, oldKey, projectId);
    } finally { db.close(); }
  };

  const allocateWithOutput = async (root: string, name: string, port: number, output: string): Promise<string> => {
    const op = await open(root);
    try {
      await op.allocate(allocation(root, name, port), claims(name, port), [
        ...targets(root).filter(t => t.role !== "env"),
        { role: "env", target: prepareFileTarget(root, output, "env") },
      ]);
      writeEnvAndLockfile(op);
      return op.projectId;
    } finally { op.finish(); }
  };

  const messageOf = (run: () => unknown): string => {
    try { run(); } catch (error) { return (error as Error).message; }
    return "";
  };

  test("a file on a detached disk is never taken for deleted when the project's disk receives that disk's old number", async () => {
    const root = project("number-reuse");
    const id = await allocateWithOutput(root, "nr", 4440, "out/.localnet.env");
    const { dev } = fs.statSync(root, { bigint: true });
    // Earlier boot: the project's disk was dev+500 and out/ was another disk, numbered dev. Now the project's disk is dev.
    rewriteStoredDevice(String(dev), String(dev + 500n), id);
    rewriteRecord(id, "env", String(dev), "2");
    // The other disk is out: out/ is the empty mount-point folder on the project's own disk.
    rmSync(path.join(root, "out/.localnet.env"));

    // The second round starts from the renumbered store.
    for (let round = 0; round < 2; round++) {
      const op = await open(root);
      try {
        expect(messageOf(() => op.file("env").publish("must not be written\n"))).toContain("cannot tell a deleted file from a missing disk");
        expect(messageOf(() => op.file("env").remove())).toContain("PATH_CHANGED");
        expect(existsSync(path.join(root, "out/.localnet.env"))).toBe(false);
        expect(op.fileReceipt("env")?.published).not.toBeNull();
      } finally { op.finish(); }
    }
  });

  test("a file hidden by a disk mounted over its deleted-looking folder is not taken for deleted", async () => {
    const root = project("hidden-by-mount");
    await allocateWithOutput(root, "hm", 4441, "out/env/.localnet.env");
    const outDir = path.join(fs.realpathSync(root), "out");
    renameSync(path.join(outDir, "env"), path.join(root, "hidden"));
    const realStatSync = fs.statSync;
    const mounted = spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      const res = realStatSync(p, opts as Parameters<typeof fs.statSync>[1]);
      return String(p) === outDir && typeof res === "object" && typeof res.dev === "bigint"
        ? Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: res.dev + 700n }) : res;
    }) as typeof fs.statSync);
    try {
      const op = await open(root);
      try {
        expect(messageOf(() => op.file("env").publish("must not be written\n"))).toContain("PATH_CHANGED");
        expect(existsSync(path.join(outDir, "env"))).toBe(false);
      } finally { op.finish(); }
    } finally { mounted.mockRestore(); }
    renameSync(path.join(root, "hidden"), path.join(outDir, "env"));
    const back = await open(root);
    try { back.file("env").verify(); } finally { back.finish(); }
  });

  test("an edited file on another disk refuses without telling its owner to delete it, and accepts the original bytes", async () => {
    const root = project("edited-elsewhere");
    const id = await allocateWithOutput(root, "ee", 4442, "out/.localnet.env");
    const outDir = path.join(fs.realpathSync(root), "out");
    const file = path.join(outDir, ".localnet.env");
    const other = String(fs.statSync(root, { bigint: true }).dev + 710n);
    rewriteRecord(id, "env", other);
    const original = readFileSync(file, "utf8");
    writeFileSync(file, `${original}MINE=1\n`);
    const [realStat, realLstat] = [fs.statSync, fs.lstatSync];
    const onOtherDisk = (p: fs.PathLike, res: unknown): unknown =>
      String(p).startsWith(outDir) && res !== null && typeof res === "object" && "dev" in res && typeof res.dev === "bigint"
        ? Object.assign(Object.create(Object.getPrototypeOf(res)), res, { dev: BigInt(other) }) : res;
    const spies = [
      spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => onOtherDisk(p, realStat(p, opts as Parameters<typeof fs.statSync>[1]))) as typeof fs.statSync),
      spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => onOtherDisk(p, realLstat(p, opts as Parameters<typeof fs.lstatSync>[1]))) as typeof fs.lstatSync),
    ];
    try {
      const op = await open(root);
      try {
        const message = messageOf(() => op.file("env").publish("new\n"));
        expect(message).toContain("PATH_CHANGED");
        expect(message).toContain("Do not delete it");
        expect(message).not.toMatch(/\bremove\b|silo release/i);
        writeFileSync(file, original);
        op.file("env").verify();
      } finally { op.finish(); }
    } finally { for (const spy of spies) spy.mockRestore(); }
  });

  test("a project whose folder is deleted never takes the live key of a peer that got the folder's inode", async () => {
    const [a, b] = [project("inode-owner"), project("inode-loser")];
    await allocateWithOutput(a, "io", 4443, "build/.localnet.env");
    const idB = await allocateWithOutput(b, "il", 4444, "build/.localnet.env");
    const folderA = fs.statSync(path.join(a, "build"), { bigint: true });
    // A's recreated folder received the inode B's folder had, so B's record was parked.
    rmSync(path.join(b, "build"), { recursive: true });
    rewriteRecord(idB, "env", `stale:${idB}:${folderA.dev}`, String(folderA.ino));

    const running = await open(a);
    try {
      const peer = await open(b);
      try {
        expect(running.fileReceipt("env")?.target.parentDevice).toBe(String(folderA.dev));
        running.file("env").publish("refreshed at the end of up\n");
        peer.file("env").publish("recreated\n");
      } finally { peer.finish(); }
      running.file("env").verify();
    } finally { running.finish(); }
  });

  test("a write cut off on a filesystem without hard links never leaves a partial lockfile", async () => {
    const root = project("cut-off");
    const op = await open(root);
    const lockPath = path.join(fs.realpathSync(root), ".silo.lock");
    const [realOpen, realWrite] = [fs.openSync, fs.writeFileSync];
    const targetFds = new Set<unknown>();
    const spies = [
      spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("Operation not supported"), { code: "ENOTSUP" }); }),
      spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
        const fd = realOpen(p, flags, mode);
        if (String(p) === lockPath) targetFds.add(fd);
        return fd;
      }),
      spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
        if (targetFds.has(file)) throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
        realWrite(file, data, options);
      }),
    ];
    try {
      await op.allocate(allocation(root, "co", 4445), claims("co", 4445), targets(root));
      messageOf(() => writeEnvAndLockfile(op));
    } finally { for (const spy of spies) spy.mockRestore(); op.finish(); }
    const next = await open(root);
    try {
      writeEnvAndLockfile(next);
      expect(JSON.parse(readFileSync(lockPath, "utf8")).projectId).toBe(next.projectId);
    } finally { next.finish(); }
  });

  test("when both generated files were replaced, the first message names both, and removing them keeps the project", async () => {
    const root = project("both-replaced");
    const id = await allocateWithOutput(root, "br", 4446, ".localnet.env");
    const files = [".localnet.env", ".silo.lock"].map(name => path.join(fs.realpathSync(root), name));
    for (const file of files) { const bytes = readFileSync(file); renameSync(file, `${file}.old`); writeFileSync(file, bytes); }

    const op = await open(root);
    try {
      const first = messageOf(() => writeEnvAndLockfile(op));
      for (const file of files) expect(first).toContain(file);
      expect(first).toContain(`\n2. Remove these files: '${files[0]}' '${files[1]}'\n3. Rerun silo env`);
      expect(first).not.toContain("silo release");
      // Removing only one still names the other, not a way that gives up the project.
      rmSync(files[0]!);
      const second = messageOf(() => writeEnvAndLockfile(op));
      expect(second).toContain(`Remove these files: '${files[1]}'\n`);
      expect(second).not.toContain("silo release");
    } finally { op.finish(); }

    // The same after the disk number changed: removing comes before release.
    const { dev } = fs.statSync(root, { bigint: true });
    rewriteStoredDevice(String(dev), String(dev + 720n), id);
    const conflict = messageOf(() => ProjectOperation.inspect(root, storePath));
    expect(conflict).toContain("ROOT_CONFLICT");
    const removal = conflict.indexOf(`remove these files: '${files[1]}' then rerun silo env`);
    expect(removal).toBeGreaterThan(0);
    expect(removal).toBeLessThan(conflict.indexOf("silo release"));
    rmSync(files[1]!);
    const after = await open(root);
    try { writeEnvAndLockfile(after); expect(after.projectId).toBe(id); } finally { after.finish(); }
  });

  test("an edited kubeconfig does not keep a deleted env file from being written again", async () => {
    const root = project("edited-kubeconfig");
    const op = await open(root);
    try {
      await op.allocate(allocation(root, "ek", 4447), claims("ek", 4447), [
        ...targets(root), { role: "kubeconfig", target: prepareFileTarget(root, ".localnet/kubeconfig", "kubeconfig") },
      ]);
      writeEnvAndLockfile(op);
      op.file("kubeconfig").publish("apiVersion: v1\n");
      writeFileSync(path.join(root, ".localnet/kubeconfig"), "apiVersion: v1\nedited: true\n");
      rmSync(path.join(root, ".localnet.env"));
      writeEnvAndLockfile(op);
      expect(existsSync(path.join(root, ".localnet.env"))).toBe(true);
      expect(messageOf(() => op.file("kubeconfig").remove())).toContain("PATH_CHANGED");
    } finally { op.finish(); }
  });
});
