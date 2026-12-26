import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync,
} from "node:fs";
import path from "node:path";
import { SiloError } from "../utils/errors";
import { AllocationSchema, BackendReceiptSchema, ExecutorCompletionSchema, FileReceiptSchema, LaunchSchema, OwnedImageCacheSchema, isOwnedImageCache, matchesResource, resourceReceiptKey } from "./lease_types";
import type { Allocation, BackendReceipt, Claim, DockerDeletionTarget, ExecutorCompletion, ExecutorContext, FileReceipt, Launch, LifecyclePhase, ObservedBackendReceipt, OwnedImageCache } from "./lease_types";
import { fileIdentity, FileTargetSchema, inspectFileParent, parsePhysicalId, prepareFileTarget, rebindDevice, refreshTargetDevice, stalePlaceholderDevice, type FileRole, type FileTarget } from "./file_target";
import { OwnedFile, appendSink } from "./owned_file";
import { assertNoLegacyState, legacyRegistryDirectories, type findLegacyState } from "./legacy_check";
import { accountStorePath } from "./allocation_domain";
import { checkPortListenerAbsent, type PortCheckFn } from "./ports";
import { STORE_BUSY_TIMEOUT_MS } from "./constants";
import { probeProcess } from "./process_identity";
import { OperationInterrupts } from "../utils/interrupt";

const MAX_PROJECTS = 10_000;
const MAX_CLAIMS = 4096;
const MAX_LAUNCHES = 1024;
/** The released 1.0.0 format. Project-only use creates and keeps stores at this format. */
const FORMAT_WITHOUT_SLOTS = 3;
/** Format 3 plus the slot tables, added by the first slot run on the host. */
const FORMAT_WITH_SLOTS = 4;
const APPLICATION_ID = 0x53494c4f;

// Slot runs are host-wide and outside every project generation. Tickets are
// AUTOINCREMENT so FIFO order survives deletion of the newest row.
const SLOT_SCHEMA = `
CREATE TABLE slot_runs (
  ticket INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  receipt TEXT NOT NULL,
  completion TEXT
);
CREATE TABLE slot_units (
  slot TEXT NOT NULL,
  unit INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES slot_runs(id),
  PRIMARY KEY (slot, unit)
);
CREATE TABLE slot_ports (
  port INTEGER PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES slot_runs(id)
);
CREATE INDEX slot_units_run ON slot_units(run_id);
CREATE INDEX slot_ports_run ON slot_ports(run_id);
PRAGMA user_version = ${FORMAT_WITH_SLOTS};
`;

const SCHEMA = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  root TEXT NOT NULL,
  digest TEXT NOT NULL,
  physical_root TEXT NOT NULL,
  retired INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0,
  operation_token TEXT,
  operation_pid INTEGER,
  operation_started TEXT
);
CREATE UNIQUE INDEX project_digest ON projects(digest) WHERE retired = 0;
CREATE UNIQUE INDEX project_physical_root ON projects(physical_root) WHERE retired = 0;
CREATE TABLE allocations (
  project_id TEXT NOT NULL REFERENCES projects(id),
  generation INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  phase TEXT NOT NULL,
  problem TEXT,
  PRIMARY KEY (project_id, generation)
);
CREATE TABLE claims (
  domain TEXT NOT NULL,
  resource TEXT NOT NULL,
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  is_prefix INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain, resource),
  FOREIGN KEY (project_id, generation) REFERENCES allocations(project_id, generation)
);
CREATE TABLE files (
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  role TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (project_id, generation, role),
  FOREIGN KEY (project_id, generation) REFERENCES allocations(project_id, generation)
);
CREATE TABLE launches (
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  id TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (project_id, generation, id),
  FOREIGN KEY (project_id, generation) REFERENCES allocations(project_id, generation)
);
CREATE TABLE resources (
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  receipt_key TEXT NOT NULL,
  receipt TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, generation, receipt_key),
  FOREIGN KEY (project_id, generation) REFERENCES allocations(project_id, generation)
);
CREATE UNIQUE INDEX resource_object_id ON resources(project_id, generation, kind, id) WHERE kind != 'volume';
CREATE UNIQUE INDEX resource_live_name ON resources(project_id, generation, kind, name) WHERE deleted = 0;
CREATE TABLE completions (
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  launch_id TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (project_id, generation, launch_id),
  FOREIGN KEY (project_id, generation, launch_id) REFERENCES launches(project_id, generation, id)
);
CREATE TABLE sinks (
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  target_key TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (project_id, generation, target_key),
  FOREIGN KEY (project_id, generation) REFERENCES allocations(project_id, generation)
);
PRAGMA user_version = ${FORMAT_WITHOUT_SLOTS};
PRAGMA application_id = ${APPLICATION_ID};
`;

type ProjectRow = {
  id: string; root: string; digest: string; physical_root: string; generation: number;
  operation_token: string | null; operation_pid: number | null; operation_started: string | null;
};
type ProjectReference = { projectId: string; root: string };
type AllocatedProjectReference = ProjectReference & { generation: number };
type OperationRecord = Pick<ProjectRow, "operation_token" | "operation_pid" | "operation_started">;
type AllocationRow = { snapshot: string; phase: LifecyclePhase; problem: string | null };
type JsonRow = { receipt: string };

const CACHE_AUTHORITY = Symbol("image-cache-deletion-authority");
export interface CacheDeletionCapability { readonly [CACHE_AUTHORITY]: true }

const cleanupRequired = (message: string): never => {
  throw new SiloError(`CLEANUP_REQUIRED: ${message}; cache receipts and claims retained`, "CLEANUP_REQUIRED");
};

/** Store authority is an active persisted creation receipt, never a parsed target. */
const activeImageCache = (db: Database, projectId: string, generation: number, key: string, allocation: Allocation): OwnedImageCache => {
  const row = db.query<JsonRow, [string, number, string]>("SELECT receipt FROM resources WHERE project_id = ? AND generation = ? AND receipt_key = ? AND deleted = 0").get(projectId, generation, key);
  if (!row) return cleanupRequired(`no active owned image-cache creation receipt for ${key}`);
  const receipt = BackendReceiptSchema.parse(JSON.parse(row.receipt));
  if (!isOwnedImageCache(receipt) || resourceReceiptKey(receipt) !== key) return cleanupRequired("image-cache receipt class or key differs");
  if (receipt.projectId !== projectId || receipt.generation !== generation || receipt.cluster !== allocation.state.identity.k3dClusterName ||
    receipt.name !== `k3d-${receipt.cluster}-images` || receipt.id !== receipt.name || !receipt.createdAt ||
    receipt.engine.endpoint !== allocation.engine?.endpoint || receipt.engine.id !== allocation.engine.id ||
    receipt.labels["io.silo.project"] !== projectId || receipt.labels["io.silo.generation"] !== String(generation) ||
    receipt.labels["k3d.cluster"] !== receipt.cluster || receipt.labels["io.silo.creation"] !== receipt.creationToken) {
    return cleanupRequired(`image-cache receipt ownership differs: ${receipt.name}`);
  }
  return receipt;
};

// A failed nonblocking read on a peer connection can leave an existing
// Bun/SQLite connection unusable on Darwin. Poll only through a sole connection.
// Registration, polling and close are synchronous so polls see whole lifetimes.
const operationConnections = new Map<string, Set<Database>>();

/** The immutable identity of one launch's completion fact, which outlives any operation. */
export type CompletionKey = { storePath: string; projectId: string; generation: number; launchId: string };

const selectCompletion = (db: Database, key: Omit<CompletionKey, "storePath">): ExecutorCompletion | null => {
  const row = db.query<JsonRow, [string, number, string]>("SELECT receipt FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?").get(key.projectId, key.generation, key.launchId);
  return row ? ExecutorCompletionSchema.parse(JSON.parse(row.receipt)) : null;
};

const FILE_AUTHORITY = Symbol("owned-file-authority");
export interface FileAuthority {
  readonly [FILE_AUTHORITY]: true;
  readonly projectId: string;
  readonly generation: number;
  assertCurrent(): void;
  assertPublishing(): void;
  assertRemoving(): void;
  receipt(): FileReceipt;
  /** The receipt after a proved deletion is cleared; `create` also makes a deleted folder again. */
  follow(create: boolean): FileReceipt;
  /** Why this file cannot be used, or null when it is absent and its deletion is proved. */
  problem(): SiloError | null;
  checkpoint(receipt: FileReceipt): void;
}

class RetirementProof {
  constructor(private readonly owner: ProjectOperation, private readonly generation: number, private readonly token: string, readonly missingRoot: boolean) {}
  assertFor(owner: ProjectOperation): void {
    owner.assertCurrent();
    if (this.owner !== owner || this.generation !== owner.generation || this.token !== owner.token) throw new SiloError("Retirement proof belongs to another operation", "STALE_OPERATION");
  }
}

export const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");

/** Only ESRCH proves absence. Permission failures and recycled live PIDs retain claims. */
export const processAbsent = (pidOrGroup: number): boolean => probeProcess(pidOrGroup) === "absent";

const MAX_SNAPSHOT_BYTES = 1024 * 1024;
type RootIdentity = { canonical: string; device: string; inode: string; physical: string; hash: string; birthtimeNs: bigint };

const rootIdentity = (root: string): RootIdentity => {
  const canonical = realpathSync(root);
  const stat = statSync(canonical, { bigint: true });
  if (!stat.isDirectory()) throw new SiloError(`Project root is not a directory: ${canonical}`, "INVALID_ROOT");
  const device = String(stat.dev);
  const inode = String(stat.ino);
  return { canonical, device, inode, physical: `${device}/${inode}`, hash: digest(canonical), birthtimeNs: stat.birthtimeNs };
};

const databaseVersion = (db: Database, create: boolean): number => {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
  const application = db.query<{ application_id: number }, []>("PRAGMA application_id").get()!.application_id;
  const known = version === FORMAT_WITH_SLOTS || version === FORMAT_WITHOUT_SLOTS;
  if (version !== 0 && (!known || application !== APPLICATION_ID)) throw new Error("Unrecognized lease-store schema or application");
  if (version === 0 && (!create || application !== 0 || db.query<{ count: number }, []>("SELECT count(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()!.count !== 0)) throw new Error("Unrecognized database at lease-store path");
  return version;
};

/** A format-3 store has no slot tables and therefore holds no slot run or slot port block. */
export const hasSlotTables = (db: Database): boolean => databaseVersion(db, false) === FORMAT_WITH_SLOTS;

const isSqliteBusy = (error: unknown): boolean =>
  error instanceof Error && (
    ("code" in error && (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED")) ||
    error.message.includes("database is locked")
  );

export const withStoreBusy = <T>(storePath: string, run: () => T): T => {
  try { return run(); }
  catch (error) {
    if (isSqliteBusy(error)) {
      throw new SiloError(`LEASE_STORE_UNAVAILABLE: cannot open ${storePath}; allocation refused`, "LEASE_STORE_UNAVAILABLE", { cause: error });
    }
    throw error;
  }
};

/**
 * `withSlots` is the one upgrade: only a slot run adds the slot tables to a
 * format-3 store. Project lifecycle commands leave a format-3 store at format
 * 3, so 1.0.0 clients sharing the host keep working until the first slot run.
 */
export const openDatabase = (storePath: string, readonly: boolean, create = !readonly, busyTimeoutMs = STORE_BUSY_TIMEOUT_MS, withSlots = false): Database => {
  let connection: Database | undefined;
  try {
    if (!readonly) {
      if (create) mkdirSync(path.dirname(storePath), { recursive: true });
      if (existsSync(storePath)) fileIdentity(storePath);
    }
    const db = new Database(storePath, { readonly, create, strict: true });
    connection = db;
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs};`);
    const initialVersion = databaseVersion(db, create);
    if (!readonly) {
      const mode = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
      if (mode?.toLowerCase() !== "delete") db.exec("PRAGMA journal_mode = DELETE;");
      db.exec("PRAGMA synchronous = FULL;");
      if (initialVersion === 0 || (withSlots && initialVersion !== FORMAT_WITH_SLOTS)) {
        db.transaction(() => {
          const version = databaseVersion(db, create);
          if (version === 0) db.exec(SCHEMA);
          // Clients that know only format 3 then refuse the store instead of
          // allocating ports without seeing slot port blocks.
          if (withSlots && version !== FORMAT_WITH_SLOTS) db.exec(SLOT_SCHEMA);
          if (withSlots) assert(hasSlotTables(db), "A slot connection opens a format-4 store");
        }).immediate();
      } else if (withSlots) {
        assert(hasSlotTables(db), "A slot connection opens a format-4 store");
      }
    }
    return db;
  } catch (cause) {
    connection?.close();
    throw new SiloError(`LEASE_STORE_UNAVAILABLE: cannot open ${storePath}; allocation refused`, "LEASE_STORE_UNAVAILABLE", { cause });
  }
};

const unallocatedAndUnlocked = (row: ProjectRow): boolean => row.generation === 0 && row.operation_token === null;

const pathMissing = (file: string): boolean => {
  try { lstatSync(file); return false; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    throw error;
  }
};

const pathExistsOrUnreadable = (file: string): boolean => {
  try { lstatSync(file); return true; }
  catch (error) { const code = (error as NodeJS.ErrnoException).code; return code !== "ENOENT" && code !== "ENOTDIR"; }
};

/** Paths that a shell takes as they are printed. */
const pasteable = (files: string[]): string => files.map(file => `'${file.replaceAll("'", "'\\''")}'`).join(" ");

const existingFilesStep = (db: Database, row: Pick<ProjectRow, "id" | "generation">): string => {
  if (row.generation <= 0) return "";
  const found = new Set<string>();
  for (const r of db.query<JsonRow, [string, number]>("SELECT receipt FROM files WHERE project_id = ? AND generation = ?").all(row.id, row.generation)) {
    const receipt = FileReceiptSchema.parse(JSON.parse(r.receipt));
    if (receipt.role === "config") continue;
    if (pathExistsOrUnreadable(receipt.target.path)) found.add(receipt.target.path);
    if (receipt.pending?.action === "publish" && pathExistsOrUnreadable(receipt.pending.temporary)) found.add(receipt.pending.temporary);
  }
  return found.size === 0 ? "" : `save any edits you want to keep and remove ${pasteable([...found])}`;
};

const rootConflict = (row: ProjectRow, message: string): SiloError =>
  new SiloError(`ROOT_CONFLICT: ${message}`, "ROOT_CONFLICT", { details: { projectId: row.id, root: row.root } });

const releaseStep = (db: Database, row: Pick<ProjectRow, "id" | "generation" | "root">, opts: { moveAside?: string; followUp?: string } = {}): string =>
  `${[existingFilesStep(db, row), opts.moveAside && `move ${opts.moveAside} aside`,
    `run silo release ${row.id} from another directory (this permanently gives up the project's ports, names, and ID)`,
    opts.moveAside && `move ${opts.moveAside} back`, opts.followUp,
  ].filter(Boolean).join(" then ")} (leftover generated files moved back will fail with PATH_CONFLICT until removed)`;

const uncompletedLaunches = (db: Database, row: Pick<ProjectRow, "id" | "generation">): string[] => {
  if (row.generation <= 0) return [];
  const completed = new Set(db.query<{ launch_id: string }, [string, number]>("SELECT launch_id FROM completions WHERE project_id = ? AND generation = ?").all(row.id, row.generation).map(r => r.launch_id));
  return db.query<JsonRow, [string, number]>("SELECT receipt FROM launches WHERE project_id = ? AND generation = ?").all(row.id, row.generation)
    .map(r => LaunchSchema.parse(JSON.parse(r.receipt)))
    .filter(l => l.phase === "granted" && !completed.has(l.id) && !(l.effect === "delete" && l.deletionTarget !== undefined))
    .map(l => `${l.kind}/${l.id}`);
};

const uncompletedConflict = (db: Database, row: ProjectRow, summary: string): SiloError | null => {
  const uncompleted = uncompletedLaunches(db, row);
  return uncompleted.length === 0 ? null : rootConflict(row, `${summary}, and unresolved launch(es) remain without a completion (${uncompleted.join(", ")}). Attach any unmounted disk or restore the original directory and generated files and run silo down once the process exits; silo release cannot retire a project while a launch has no completion.`);
};

const samePathInodeConflict = (db: Database, canonical: string, row: ProjectRow): SiloError =>
  uncompletedConflict(db, row, `${canonical} has a different directory inode than recorded for project ${row.id}`)
  ?? rootConflict(row, `${canonical} has a different directory inode than recorded for project ${row.id}. If this project lives on a separate disk that is not mounted, attach that disk first. If the original directory was moved, restore it and run silo down --clean. Only if the original directory was permanently deleted: ${releaseStep(db, row, { moveAside: canonical, followUp: "run silo env" })}.`);

const samePathLegacyNoSnapshotConflict = (db: Database, canonical: string, row: ProjectRow): SiloError =>
  uncompletedConflict(db, row, `${canonical} matched project ${row.id}'s path and inode after a device-number change, with no recorded snapshot file or birth time`)
  ?? rootConflict(row, `${canonical} matched project ${row.id}'s path and inode after a device-number change, but no recorded snapshot file remains on disk and this older record has no stored directory birth time. Nothing is exported on disk for this allocation (only reserved ports and names are held). If this project lives on a separate disk that is not mounted, attach that disk first. Otherwise, to release the reservation and reallocate: ${releaseStep(db, row, { moveAside: canonical, followUp: "rerun silo env or silo up" })}.`);

const numbered = (steps: (string | false)[]): string => steps.filter(Boolean).map((step, index) => `\n${index + 1}. ${step}`).join("");

const samePathProofConflict = (db: Database, canonical: string, row: ProjectRow, proof: FailedProof): SiloError => {
  const changed = proof.removalProves ? pasteable(changedFiles(db, row, proof.rootDevice)) : "";
  return uncompletedConflict(db, row, `${canonical} matches project ${row.id}'s path and inode, but ${proof.observation}`)
    ?? rootConflict(row, `${canonical} matches project ${row.id}'s path and inode, but ${proof.observation}.${numbered([
      "If this project lives on a separate disk that is not mounted, attach that disk and retry.",
      changed !== "" && `Generated files were changed or replaced outside silo. Save any edits you want to keep, remove these files: ${changed} then rerun silo env or silo down --clean. This keeps the project's ports and names.`,
      changed === "" && "If you moved or edited the original generated files and can put them back, restore them and run silo down --clean.",
      `Only if that does not help: ${releaseStep(db, row, { moveAside: canonical, followUp: "run silo env" })}.`,
    ])}`);
};

const differentPathConflict = (db: Database, canonical: string, row: ProjectRow): SiloError =>
  uncompletedConflict(db, row, `${canonical} conflicts with recorded root ${row.root} (project ${row.id})`)
  ?? rootConflict(row, `${canonical} conflicts with recorded root ${row.root} (project ${row.id}). If ${row.root} lives on a separate disk that is not mounted, attach that disk first and run a writable silo command there before retrying. If ${row.root} was moved here, move it back before running silo down --clean. Only if ${row.root} was permanently deleted: ${releaseStep(db, row)}.`);

const busyPeerConflict = (canonical: string, physical: string, peer: ProjectRow): SiloError =>
  rootConflict(peer, `${canonical} cannot claim device/inode ${physical} while project ${peer.id} (${peer.root}) has an active or unrecovered operation (pid ${peer.operation_pid ?? "unknown"}). Wait for that operation to finish (or recover it with silo down in ${peer.root} once its process is absent), then retry.`);

const unprovablePeerConflict = (db: Database, canonical: string, physical: string, peer: ProjectRow, reason: string): SiloError =>
  uncompletedConflict(db, peer, `${canonical} cannot claim device/inode ${physical} because project ${peer.id} (${peer.root}) still holds it (${reason})`)
  ?? rootConflict(peer, `${canonical} cannot claim device/inode ${physical} because project ${peer.id} (${peer.root}) still holds it and could not be proved at a new device number (${reason}). If ${peer.root} lives on a separate disk that is not mounted, attach that disk first. Otherwise resolve project ${peer.id} in ${peer.root} (restore its directory or generated files and run silo down --clean, or ${releaseStep(db, peer, { moveAside: peer.root })}).`);

const fileMatchesInodeAndHash = (filePath: string, expectedDevice: string, expectedInode: string, expectedHash: string): boolean => {
  let stat;
  try { stat = lstatSync(filePath, { bigint: true }); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_SNAPSHOT_BYTES)) return false;
  if (String(stat.dev) !== expectedDevice || String(stat.ino) !== expectedInode) return false;
  return digest(readFileSync(filePath)) === expectedHash;
};

const snapshotMatchesOnDisk = (receipt: FileReceipt, parentDevice: string): boolean => {
  if (receipt.pending?.action === "publish") {
    const pendingId = parsePhysicalId(receipt.pending.identity);
    if (pendingId && (
      fileMatchesInodeAndHash(receipt.target.path, parentDevice, pendingId.inode, receipt.pending.hash) ||
      fileMatchesInodeAndHash(receipt.pending.temporary, parentDevice, pendingId.inode, receipt.pending.hash)
    )) return true;
  }
  if (receipt.published !== null) {
    const publishedId = parsePhysicalId(receipt.published.identity);
    if (publishedId && fileMatchesInodeAndHash(receipt.target.path, parentDevice, publishedId.inode, receipt.published.hash)) {
      return true;
    }
  }
  return false;
};

type FailedProof = { ok: false; kind: "proof" | "legacy-no-snapshot"; observation: string; rootDevice: string; removalProves: boolean };
type ContinuityResult = { ok: true } | FailedProof;

/** The disk number behind a parked placeholder. An other-disk mark never yields a number. */
const rawDevice = (device: string): string => device.replace(/^stale:[^:]+:/, "");
const recordedRootDevice = (row: ProjectRow): string => rawDevice(parsePhysicalId(row.physical_root)!.device);

const fileReceipts = (db: Database, row: Pick<ProjectRow, "id" | "generation">): FileReceipt[] =>
  db.query<JsonRow, [string, number]>("SELECT receipt FROM files WHERE project_id = ? AND generation = ?")
    .all(row.id, row.generation).map(r => FileReceiptSchema.parse(JSON.parse(r.receipt)));

/** Whether silo's own file, or its recorded temporary file, should be on disk. */
const expectsFile = ({ pending, published, target }: FileReceipt): boolean =>
  pending?.action === "publish" || (published !== null && (pending === null || !pathMissing(target.path)));

const isGone = ({ pending, target }: FileReceipt): boolean =>
  pathMissing(target.path) && (pending?.action !== "publish" || pathMissing(pending.temporary));

/** A file directly in the root folder is on its disk; any other record must carry the root's recorded number. */
const sharesRootDisk = (target: FileTarget, row: ProjectRow): boolean =>
  target.parent === row.root || rawDevice(target.parentDevice) === recordedRootDevice(row);

/** The record shares the root's disk, and the nearest existing folder on its literal path is on that disk now. */
const isOnRootDisk = (target: FileTarget, row: ProjectRow, rootDevice: string): boolean => {
  if (!sharesRootDisk(target, row)) return false;
  const folder = inspectFileParent(target);
  return folder.status !== "changed" && String(folder.stat.dev) === rootDevice;
};

/** Files on the root's own disk that are present but are not silo's recorded bytes. */
const changedFiles = (db: Database, row: ProjectRow, rootDevice: string): string[] =>
  fileReceipts(db, row).filter(r => r.role !== "config" && isOnRootDisk(r.target, row, rootDevice)).flatMap(({ target, published, pending }) => {
    const write = pending?.action === "publish" ? pending : null;
    const isRecorded = (file: string, records: ({ identity: string; hash: string } | null)[]): boolean =>
      records.some(record => record !== null && fileMatchesInodeAndHash(file, rootDevice, parsePhysicalId(record.identity)!.inode, record.hash));
    return [
      ...(pathMissing(target.path) || isRecorded(target.path, [published, write]) ? [] : [target.path]),
      ...(write === null || pathMissing(write.temporary) || isRecorded(write.temporary, [write]) ? [] : [write.temporary]),
    ];
  });

const inspectInRootSnapshots = (db: Database, row: ProjectRow, identity: RootIdentity): { expected: number; matched: number; mismatched: number } => {
  const counts = { expected: 0, matched: 0, mismatched: 0 };
  for (const snapshot of fileReceipts(db, row)) {
    if (snapshot.role === "config" || snapshot.target.base !== row.root || !sharesRootDisk(snapshot.target, row) || !expectsFile(snapshot)) continue;
    counts.expected += 1;
    const folder = inspectFileParent(snapshot.target);
    const onRootDisk = isOnRootDisk(snapshot.target, row, identity.device);
    if (onRootDisk && isGone(snapshot)) continue;
    if (onRootDisk && "stat" in folder && String(folder.stat.ino) === snapshot.target.parentInode && snapshotMatchesOnDisk(snapshot, identity.device)) counts.matched += 1;
    else counts.mismatched += 1;
  }
  return counts;
};

/** One question, asked once: is this the recorded project folder? */
const verifyRootContinuity = (db: Database, row: ProjectRow, identity: RootIdentity): ContinuityResult => {
  assert(row.generation > 0, "Root continuity proof applies to allocated projects");
  const { expected, matched, mismatched } = inspectInRootSnapshots(db, row, identity);
  if (matched > 0) return { ok: true };
  const recorded = readAllocation(db, row)?.allocation.rootBirthtimeNs;
  const birthMatches = identity.birthtimeNs !== 0n && String(identity.birthtimeNs) === recorded;
  if (mismatched === 0 && birthMatches) return { ok: true };
  const failed = (observation: string, kind: FailedProof["kind"] = "proof"): FailedProof => ({ ok: false, kind, observation, rootDevice: identity.device, removalProves: birthMatches });
  if (mismatched > 0) return failed("none of its generated files could be verified");
  if (recorded === undefined) {
    return expected === 0
      ? failed("no recorded snapshot file remains on disk and this older record has no stored directory birth time", "legacy-no-snapshot")
      : failed("none of its generated files are on disk and this older record has no stored directory birth time");
  }
  return failed(identity.birthtimeNs === 0n
    ? "no generated file remains and the filesystem reports no directory birth time"
    : "none of its generated files could be verified and the directory birth time does not match the allocation");
};

const continuityConflict = (db: Database, canonical: string, row: ProjectRow, proof: FailedProof): SiloError =>
  proof.kind === "legacy-no-snapshot" ? samePathLegacyNoSnapshotConflict(db, canonical, row) : samePathProofConflict(db, canonical, row, proof);

/** Why this file cannot be used. An absent file has no problem only when it was deleted on the project's own disk; every doubt is a refusal. */
const fileRefusal = (db: Database, project: ProjectRow, receipt: FileReceipt, rootProved: boolean): SiloError | null => {
  const root = rootIdentity(project.root);
  const { path: file } = receipt.target;
  const folder = inspectFileParent(receipt.target);
  if (folder.status === "changed") {
    return new SiloError(`PATH_CHANGED: ${folder.path} is missing, a link, or not a folder. Put the original folder back and retry.`, "PATH_CHANGED");
  }
  if (!isOnRootDisk(receipt.target, project, root.device)) {
    return new SiloError(`PATH_CHANGED: ${file} was not written on the project's own disk, and silo cannot tell a deleted file from a missing disk. Silo changes nothing there.${numbered([
      "If its disk is not attached, attach it and retry.",
      !pathMissing(file) && `If ${file} was edited, put its original content back into the same file and retry. Silo accepts only the original file: one saved anew by an editor or sed -i is another file, even with the same content. Do not delete it: silo could not accept the deletion.`,
      'If that does not help, read "A file on another disk" in docs/troubleshooting.md (silo doc troubleshooting).',
    ])}`, "PATH_CHANGED");
  }
  const proof: ContinuityResult = rootProved ? { ok: true } : verifyRootContinuity(db, project, root);
  if (proof.ok && isGone(receipt)) return null;
  const changed = proof.ok || proof.removalProves ? changedFiles(db, project, root.device) : [];
  if (changed.length > 0) {
    return new SiloError(`PATH_CHANGED: generated files were changed or replaced outside silo. Silo will not overwrite or delete them.${numbered([
      "Save any edits you want to keep.", `Remove these files: ${pasteable(changed)}`,
      "Rerun silo env, or silo down --clean to remove the project. Silo kept its ports and names.",
    ])}`, "PATH_CHANGED");
  }
  return proof.ok ? null : continuityConflict(db, root.canonical, project, proof);
};

/** The refusal that a file causes now. A stored one would outlive its cause. An unfinished write is left to down, which completes it. */
const currentFileRefusal = (db: Database, project: ProjectRow): SiloError | null => {
  for (const receipt of project.generation > 0 ? fileReceipts(db, project) : []) {
    if (receipt.role === "config" || receipt.published === null || receipt.pending !== null) continue;
    const folder = inspectFileParent(receipt.target);
    if (folder.status !== "changed" && snapshotMatchesOnDisk(receipt, String(folder.stat.dev))) continue;
    const refusal = fileRefusal(db, project, receipt, false);
    if (refusal) return refusal;
  }
  return null;
};

const lookupProject = (db: Database, root: RootIdentity): ProjectRow | null => {
  const row = db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE retired = 0 AND digest = ?").get(root.hash);
  if (!row) return null;
  if (row.root !== root.canonical) throw differentPathConflict(db, root.canonical, row);
  if (row.physical_root !== root.physical) {
    if (unallocatedAndUnlocked(row)) return null;
    const parsed = parsePhysicalId(row.physical_root);
    if (!parsed || parsed.inode !== root.inode) throw samePathInodeConflict(db, root.canonical, row);
    if (row.generation > 0) {
      const proof = verifyRootContinuity(db, row, root);
      if (!proof.ok) throw continuityConflict(db, root.canonical, row, proof);
    }
  } else if (row.generation > 0) {
    // Same physical_root: reject another volume whose non-zero birth time differs when no intact file matches.
    // Records without a stored creation time (1.4.x or 0n) keep pre-change read behavior until a receipt must be cleared.
    const recorded = readAllocation(db, row)?.allocation.rootBirthtimeNs;
    if (recorded !== undefined && root.birthtimeNs !== 0n && String(root.birthtimeNs) !== recorded) {
      const proof = verifyRootContinuity(db, row, root);
      if (!proof.ok) throw continuityConflict(db, root.canonical, row, proof);
    }
  }
  if (unallocatedAndUnlocked(row) && db.query("SELECT 1 FROM allocations WHERE project_id = ? LIMIT 1").get(row.id)) return null;
  return row;
};

const assertRootMissing = ({ id, root }: ProjectRow): void => {
  if (!pathMissing(root)) {
    throw new SiloError(`Project ${id} still has a root at ${root}. Run silo down --clean from that project.`, "PROJECT_ROOT_EXISTS");
  }
};

const operationAvailable = (row: ProjectRow, recover: boolean): boolean =>
  row.operation_token === null || (recover && row.operation_pid !== null && processAbsent(row.operation_pid));

const takeOperation = (db: Database, projectId: string, token: string): void => {
  db.query("UPDATE projects SET operation_token = ?, operation_pid = ?, operation_started = ? WHERE id = ?")
    .run(token, process.pid, new Date().toISOString(), projectId);
};

/** Called in the writer transaction after retirement proof or for an idle legacy row. */
const discardProject = (db: Database, projectId: string): void => {
  // Leave claims, uncertain sinks and active resources to block deletion through their foreign keys.
  db.query("DELETE FROM resources WHERE project_id = ? AND deleted = 1").run(projectId);
  for (const table of ["completions", "launches", "files", "allocations"]) {
    db.query(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
  db.query("DELETE FROM projects WHERE id = ?").run(projectId);
};

type FileTargetUpdate = { role: string; oldKey: string; newKey: string; receipt: FileReceipt; target: FileTarget };
type SinkTargetUpdate = { oldKey: string; newKey: string; receipt: string; target: FileTarget };

const tryRootIdentity = (root: string): { ok: true; identity: RootIdentity } | { ok: false; missing: boolean; reason: string } => {
  try { return { ok: true, identity: rootIdentity(root) }; }
  catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, missing: true, reason: "its recorded directory is missing" };
    if (error instanceof SiloError && error.code === "INVALID_ROOT") return { ok: false, missing: false, reason: "its recorded path is no longer a directory" };
    return { ok: false, missing: false, reason: `its recorded path could not be read (${code || "unreadable"})` };
  }
};

const peerDeviceBusy = (peer: ProjectRow): boolean =>
  peer.operation_token !== null && (peer.operation_pid === null || !processAbsent(peer.operation_pid));

const rebindParentIdentity = (target: FileTarget, dev: string, ino: string): FileTarget => ({
  ...target, parentDevice: dev, parentInode: ino, key: `${dev}/${ino}/${path.basename(target.path).toLowerCase()}`,
});

/** The same record on the same folder and files, under another device number. */
const renumber = (receipt: FileReceipt, newDevice: string): FileReceipt => {
  const { target, published, pending } = receipt;
  const identity = (recorded: string): string => rebindDevice(recorded, target.parentDevice, newDevice);
  return {
    ...receipt,
    target: rebindParentIdentity(target, newDevice, target.parentInode),
    published: published && { ...published, identity: identity(published.identity) },
    pending: pending?.action === "publish" ? { ...pending, identity: identity(pending.identity) } : pending,
  };
};

/**
 * Where each record is now that the root is at `newRootDevice`. A record that
 * shares the root's recorded disk keeps sharing it; no other record ever
 * starts to, even when the root receives that other disk's old number.
 */
const collectTargetUpdates = (db: Database, project: ProjectRow, newRootDevice: string): { files: FileTargetUpdate[]; sinks: SinkTargetUpdate[] } => {
  if (project.generation === 0) return { files: [], sinks: [] };
  const follow = (receipt: FileReceipt): FileReceipt => {
    const { role, target, published, pending } = receipt;
    const unwritten = published === null && pending === null;
    const device = rawDevice(target.parentDevice);
    const state = inspectFileParent(target);
    const folder = state.status === "ok" || state.status === "identity-changed" ? { device: String(state.stat.dev), inode: String(state.stat.ino) } : null;
    const sameInode = folder?.inode === target.parentInode;
    if (sharesRootDisk(target, project)) {
      if (folder?.device === newRootDevice && sameInode) return renumber(receipt, newRootDevice);
      if (folder?.device === newRootDevice && role !== "config" && isGone(receipt)
        && (unwritten || verifyRootContinuity(db, project, rootIdentity(project.root)).ok)) {
        return { role, target: rebindParentIdentity(target, folder.device, folder.inode), published: null, pending: null };
      }
      // Without a folder to see, the record keeps the root's number but claims no live key.
      return device === newRootDevice ? receipt : renumber(receipt, stalePlaceholderDevice(project.id, newRootDevice));
    }
    if (folder && sameInode && (role === "config" || unwritten || snapshotMatchesOnDisk(receipt, folder.device)
      || (folder.device !== newRootDevice && !expectsFile(receipt)))) {
      return renumber(receipt, folder.device);
    }
    return device === newRootDevice ? renumber(receipt, `stale:${project.id}:other-disk:${device}`) : receipt;
  };
  const files = fileReceipts(db, project).flatMap((parsed): FileTargetUpdate[] => {
    const receipt = follow(parsed);
    return receipt.target.key === parsed.target.key ? [] : [{ role: parsed.role, oldKey: parsed.target.key, newKey: receipt.target.key, receipt, target: receipt.target }];
  });
  const sinks: SinkTargetUpdate[] = [];
  const sinkRows = db.query<{ target_key: string; receipt: string }, [string, number]>(
    "SELECT target_key, receipt FROM sinks WHERE project_id = ? AND generation = ?",
  ).all(project.id, project.generation);
  for (const row of sinkRows) {
    const parsed = JSON.parse(row.receipt) as Record<string, unknown>;
    const target = FileTargetSchema.parse(parsed.target);
    const refreshed = refreshTargetDevice(target);
    if (!refreshed) continue;
    sinks.push({
      oldKey: row.target_key, newKey: refreshed.target.key,
      receipt: JSON.stringify({ ...parsed, target: refreshed.target }), target: refreshed.target,
    });
  }
  return { files, sinks };
};

/**
 * Parks one stale project's physical_root onto its unique `stale:<id>:<dev>`
 * placeholder without reading the peer's disk. Keeps its inode, ports, names,
 * resources, and operation token intact.
 */
const parkPeerRoot = (db: Database, peer: ProjectRow): void => {
  const parsed = parsePhysicalId(peer.physical_root);
  assert(parsed !== null, "Active project physical_root must parse");
  const placeholder = stalePlaceholderDevice(peer.id, parsed.device);
  db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(`${placeholder}/${parsed.inode}`, peer.id);
};

/**
 * Parks one stale file-target claim (and its owning files/sinks row) onto the
 * holder's unique placeholder without reading the peer's disk. Returns false
 * when the holder recorded the same canonical parent and folded leaf (a live
 * PATH_CONFLICT).
 */
const parkPeerFileTarget = (db: Database, peerId: string, peerGeneration: number, key: string, requesterTarget: FileTarget): boolean => {
  const requesterLeaf = path.basename(requesterTarget.path).toLowerCase();
  const samePath = (target: FileTarget): boolean =>
    target.parent === requesterTarget.parent && path.basename(target.path).toLowerCase() === requesterLeaf;

  const fileRows = db.query<{ role: string; receipt: string }, [string, number]>(
    "SELECT role, receipt FROM files WHERE project_id = ? AND generation = ?",
  ).all(peerId, peerGeneration);
  for (const row of fileRows) {
    const parsed = FileReceiptSchema.parse(JSON.parse(row.receipt));
    if (parsed.target.key !== key) continue;
    if (samePath(parsed.target)) return false;
    const placeholder = stalePlaceholderDevice(peerId, parsed.target.parentDevice);
    const nextReceipt = renumber(parsed, placeholder);
    const rebound = nextReceipt.target;
    db.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?").run(key, peerId, peerGeneration);
    db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(FileReceiptSchema.parse(nextReceipt)), peerId, peerGeneration, row.role);
    db.query("INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES ('file-target', ?, ?, ?, 0)").run(rebound.key, peerId, peerGeneration);
    return true;
  }

  const sinkRows = db.query<{ target_key: string; receipt: string }, [string, number]>(
    "SELECT target_key, receipt FROM sinks WHERE project_id = ? AND generation = ?",
  ).all(peerId, peerGeneration);
  for (const row of sinkRows) {
    if (row.target_key !== key) continue;
    const parsed = JSON.parse(row.receipt) as Record<string, unknown>;
    const target = FileTargetSchema.parse(parsed.target);
    if (samePath(target)) return false;
    const placeholder = stalePlaceholderDevice(peerId, target.parentDevice);
    const rebound = rebindParentIdentity(target, placeholder, target.parentInode);
    db.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?").run(key, peerId, peerGeneration);
    db.query("UPDATE sinks SET target_key = ?, receipt = ? WHERE project_id = ? AND generation = ? AND target_key = ?")
      .run(rebound.key, JSON.stringify({ ...parsed, target: rebound }), peerId, peerGeneration, key);
    db.query("INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES ('file-target', ?, ?, ?, 0)").run(rebound.key, peerId, peerGeneration);
    return true;
  }
  return false;
};

const claimFileTarget = (db: Database, projectId: string, generation: number, key: string, target: FileTarget): void => {
  const holder = db.query<{ project_id: string; generation: number; root: string }, [string]>(
    "SELECT claims.project_id, claims.generation, projects.root FROM claims JOIN projects ON projects.id = claims.project_id WHERE claims.domain = 'file-target' AND claims.resource = ?",
  ).get(key);
  if (holder && (holder.project_id === projectId || !parkPeerFileTarget(db, holder.project_id, holder.generation, key, target))) {
    throw new SiloError(`PATH_CONFLICT: file-target/${key} belongs to ${holder.root}; choose another name or output.`, "PATH_CONFLICT", { details: { owner: holder.root, resource: { domain: "file-target", resource: key } } });
  }
  db.query("INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES ('file-target', ?, ?, ?, 0)").run(key, projectId, generation);
};

/**
 * Atomically refreshes one proven project's physical_root and file/sink
 * targets inside the caller's BEGIN IMMEDIATE transaction without reading any
 * peer's disk. Any peer holding a needed physical_root or distinct-path
 * file-target key has that one stale entry parked on its own placeholder.
 */
const refreshProvenProject = (db: Database, project: ProjectRow, newPhysical: string): void => {
  if (project.physical_root !== newPhysical) {
    const occupant = db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE retired = 0 AND physical_root = ?").get(newPhysical);
    if (occupant && occupant.id !== project.id) parkPeerRoot(db, occupant);
    db.query("UPDATE projects SET physical_root = ? WHERE id = ?").run(newPhysical, project.id);
  }

  const { files: fileUpdates, sinks: sinkUpdates } = collectTargetUpdates(db, project, parsePhysicalId(newPhysical)!.device);
  if (fileUpdates.length === 0 && sinkUpdates.length === 0) return;

  for (const u of fileUpdates) {
    db.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?").run(u.oldKey, project.id, project.generation);
  }
  for (const u of sinkUpdates) {
    db.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?").run(u.oldKey, project.id, project.generation);
    db.query("DELETE FROM sinks WHERE project_id = ? AND generation = ? AND target_key = ?").run(project.id, project.generation, u.oldKey);
  }
  for (const u of fileUpdates) {
    db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(FileReceiptSchema.parse(u.receipt)), project.id, project.generation, u.role);
    claimFileTarget(db, project.id, project.generation, u.newKey, u.target);
  }
  for (const u of sinkUpdates) {
    db.query("INSERT INTO sinks (project_id, generation, target_key, receipt) VALUES (?, ?, ?, ?)").run(project.id, project.generation, u.newKey, u.receipt);
    claimFileTarget(db, project.id, project.generation, u.newKey, u.target);
  }
};

const clearRootConflicts = (db: Database, root: RootIdentity): void => {
  // Discard idle rows for this canonical path first.
  const sameDigest = db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE retired = 0 AND digest = ?").all(root.hash);
  for (const row of sameDigest) {
    if (!unallocatedAndUnlocked(row)) throw differentPathConflict(db, root.canonical, row);
    discardProject(db, row.id);
  }
  const occupant = db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE retired = 0 AND physical_root = ?").get(root.physical);
  if (!occupant) return;

  const probe = tryRootIdentity(occupant.root);
  if (!probe.ok) {
    if (unallocatedAndUnlocked(occupant)) { discardProject(db, occupant.id); return; }
    throw probe.missing ? differentPathConflict(db, root.canonical, occupant) : unprovablePeerConflict(db, root.canonical, root.physical, occupant, probe.reason);
  }
  if (probe.identity.canonical !== occupant.root) {
    if (unallocatedAndUnlocked(occupant)) { discardProject(db, occupant.id); return; }
    throw unprovablePeerConflict(db, root.canonical, root.physical, occupant, "its recorded path now resolves elsewhere");
  }
  if (probe.identity.physical === occupant.physical_root) {
    throw differentPathConflict(db, root.canonical, occupant);
  }
  if (unallocatedAndUnlocked(occupant)) { discardProject(db, occupant.id); return; }
  if (peerDeviceBusy(occupant)) throw busyPeerConflict(root.canonical, root.physical, occupant);
  const parsed = parsePhysicalId(occupant.physical_root);
  if (!parsed || parsed.inode !== probe.identity.inode) {
    throw unprovablePeerConflict(db, root.canonical, root.physical, occupant, "its directory inode differs");
  }
  if (occupant.generation > 0) {
    let proof: ContinuityResult;
    try { proof = verifyRootContinuity(db, occupant, probe.identity); }
    catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "unreadable";
      throw unprovablePeerConflict(db, root.canonical, root.physical, occupant, `its recorded files could not be read (${code})`);
    }
    if (!proof.ok) throw unprovablePeerConflict(db, root.canonical, root.physical, occupant, proof.observation);
  }
  refreshProvenProject(db, occupant, probe.identity.physical);
};

const readAllocation = (db: Database, project: ProjectRow): { allocation: Allocation; phase: LifecyclePhase; problem: string | null } | null => {
  if (project.generation === 0) return null;
  const row = db.query<AllocationRow, [string, number]>("SELECT snapshot, phase, problem FROM allocations WHERE project_id = ? AND generation = ?").get(project.id, project.generation);
  if (!row) throw new SiloError("Committed allocation is missing; refusing recovery", "LEASE_STORE_UNAVAILABLE");
  return { allocation: AllocationSchema.parse(JSON.parse(row.snapshot)), phase: row.phase, problem: row.problem };
};

export type ProjectInspection = {
  schemaVersion: 1; projectId: string; root: string; generation: number;
  phase: LifecyclePhase | "unallocated"; problem: string | null;
  operation: { token: string; pid: number | null; startedAt: string | null } | null;
  allocation: Allocation | null; claims: Claim[]; resources: (BackendReceipt & { deleted: boolean })[]; launches: Launch[];
  files: FileReceipt[]; sinks: unknown[];
  completions: ExecutorCompletion[];
};

type OperationOptions = {
  storePath?: string;
  legacyInputs?: Parameters<typeof findLegacyState>[1];
  recover?: boolean;
  executorEntrypoint?: string;
  listenerProbe?: PortCheckFn;
};

/** The sole mutation capability: every effect is fenced by this root, generation and operation. */
export class ProjectOperation {
  private closed = false;
  private rootProved = false;
  private sealedInterruptionRow: AllocationRow | null = null;
  private readonly cacheCapabilities = new WeakMap<CacheDeletionCapability, { key: string; generation: number; token: string }>();
  private readonly cacheCreations = new Set<string>();
  private mutationState: "active" | "allocating" | "proving-retirement" | "retiring" = "active";

  private constructor(
    private readonly db: Database,
    readonly storePath: string,
    private project: ProjectRow,
    readonly token: string,
    readonly executorEntrypoint: string,
    readonly completionJournal: "account" | "parent",
    private readonly listenerProbe: PortCheckFn,
    private readonly protectedDirectories: readonly string[],
  ) {
    const connections = operationConnections.get(storePath) ?? new Set<Database>();
    connections.add(db);
    operationConnections.set(storePath, connections);
    OperationInterrupts.current()?.recordWith({
      storePath, projectId: this.projectId, generation: () => this.generation,
      revision: () => JSON.stringify(this.interruptionRow()),
      record: error => this.recordInterruption(error),
    });
  }

  readonly signal = OperationInterrupts.current()?.signal;

  private interruptionRow(): AllocationRow | null {
    if (this.closed) return this.sealedInterruptionRow;
    return this.db.query<AllocationRow, [string, number]>("SELECT snapshot, phase, problem FROM allocations WHERE project_id = ? AND generation = ?").get(this.projectId, this.generation);
  }

  private recordInterruption(error: unknown): void {
    // The foreground Tilt wait releases its operation capability so down can
    // acquire it. Record the signal even in that gap, but never write through
    // another operation's fence or into a changed allocation. The closed
    // capability's last revision also fences a later restart in this generation.
    const row = this.interruptionRow();
    if (!row) return;
    const db = this.closed ? openDatabase(this.storePath, false, false) : this.db;
    try {
      withStoreBusy(this.storePath, () => db.transaction(() => {
        db.query(`UPDATE allocations SET phase = 'cleanup-required', problem = ?
          WHERE project_id = ? AND generation = ? AND EXISTS (
            SELECT 1 FROM projects WHERE id = ? AND generation = ?
              AND (operation_token = ? OR (operation_token IS NULL
                AND snapshot = ? AND phase = ? AND problem IS ?)))`)
          .run((error instanceof Error ? error.message : String(error)).slice(0, 4096), this.projectId, this.generation, this.projectId, this.generation, this.token, row.snapshot, row.phase, row.problem);
      }).immediate());
    } finally { if (this.closed) db.close(); }
  }

  static async open(root: string, options: OperationOptions = {}): Promise<ProjectOperation> {
    const owner = await ProjectOperation.acquire(root, options, false);
    assert(owner !== null, "A creating acquisition must return an operation");
    return owner;
  }

  static openExisting(root: string, options: OperationOptions = {}): Promise<ProjectOperation | null> {
    return ProjectOperation.acquire(root, options, true);
  }

  private static async acquire(root: string, options: OperationOptions, existingOnly: boolean): Promise<ProjectOperation | null> {
    await assertNoLegacyState(root, options.legacyInputs);
    OperationInterrupts.current()?.throwIfAborted();
    const identity = rootIdentity(root);
    const storePath = options.storePath ?? accountStorePath();
    if (existingOnly && !existsSync(storePath)) return null;
    const db = openDatabase(storePath, false, !existingOnly);
    const token = randomUUID();
    try {
      const project = db.transaction((): ProjectRow | null => {
        let row = lookupProject(db, identity);
        if (!row && existingOnly) return null;
        if (!row) {
          clearRootConflicts(db, identity);
          const count = db.query<{ count: number }, []>("SELECT count(*) AS count FROM projects").get()!.count;
          if (count >= MAX_PROJECTS) throw new SiloError("Lease store project limit reached", "STORE_FULL");
          db.query("INSERT INTO projects (id, root, digest, physical_root) VALUES (?, ?, ?, ?)").run(randomUUID(), identity.canonical, identity.hash, identity.physical);
          row = lookupProject(db, identity)!;
        }
        if (!operationAvailable(row, options.recover === true)) {
          throw new SiloError(`BUSY: project ${row.root} has operation ${row.operation_token} (pid ${row.operation_pid}). Use status; recover through down only after its owner is absent.`, "BUSY");
        }
        refreshProvenProject(db, row, identity.physical);
        row = { ...row, physical_root: identity.physical };
        takeOperation(db, row.id, token);
        return { ...row, operation_token: token, operation_pid: process.pid };
      }).immediate();
      if (!project) { db.close(); return null; }
      return new ProjectOperation(db, storePath, project, token,
        options.executorEntrypoint ?? new URL("../cli.ts", import.meta.url).pathname,
        options.storePath === undefined ? "account" : "parent",
        options.listenerProbe ?? checkPortListenerAbsent,
        legacyRegistryDirectories(options.legacyInputs),
      );
    } catch (error) {
      db.close();
      return withStoreBusy(storePath, () => { throw error; });
    }
  }

  /** Lists allocated records by stored identity, even when their roots cannot be opened. */
  static listAllocated(storePath = accountStorePath()): AllocatedProjectReference[] {
    if (pathMissing(storePath)) return [];
    const db = openDatabase(storePath, true);
    try {
      return withStoreBusy(storePath, () => db.query<AllocatedProjectReference, []>(
        "SELECT id AS projectId, root, generation FROM projects WHERE retired = 0 AND generation > 0 ORDER BY root, id",
      ).all());
    } finally { db.close(); }
  }

  /** Retires the exact missing-root project after proving it has no remaining effects. */
  static async release(projectId: string, storePath = accountStorePath()): Promise<AllocatedProjectReference> {
    const notFound = () => new SiloError(`No allocated project lease for ID ${projectId}.`, "LEASE_NOT_FOUND");
    if (pathMissing(storePath)) throw notFound();
    const db = openDatabase(storePath, false, false);
    let owner: ProjectOperation | undefined;
    let project: ProjectRow | undefined;
    const token = randomUUID();
    try {
      project = withStoreBusy(storePath, () => db.transaction(() => {
        const row = db.query<ProjectRow, [string]>("SELECT * FROM projects WHERE id = ? AND retired = 0 AND generation > 0").get(projectId);
        if (!row) throw notFound();
        assertRootMissing(row);
        if (!operationAvailable(row, true)) {
          throw new SiloError(`BUSY: project ${row.id} at ${row.root} has an operation (pid ${row.operation_pid}). Wait for its owner to exit, then retry silo release.`, "BUSY");
        }
        takeOperation(db, row.id, token);
        return row;
      }).immediate());
      owner = new ProjectOperation(db, storePath, project, token, import.meta.path, "parent", checkPortListenerAbsent, []);
      owner.applyCompletions();
      const missingContext = { root: process.cwd() };
      const { captureFinishedProducers, verifyResource } = await import("../backends/ownership");
      for (const launch of owner.launches()) {
        if (launch.phase === "planned") owner.markLaunchTerminal(launch.id);
        else if (launch.phase === "exited" && launch.effect === "none" && !launch.reconciled && owner.launchIsAbsent(launch)) {
          owner.checkpointLaunch({ ...launch, terminal: true, reconciled: true });
        } else if (!launch.terminal && launch.effect === "delete" && owner.launchIsAbsent(launch)) {
          owner.markLaunchTerminal(launch.id);
        }
      }
      await captureFinishedProducers(owner, missingContext);
      for (const receipt of owner.resources()) {
        if (!(await verifyResource(owner, receipt, missingContext))) owner.recordResourceAbsence(receipt);
      }
      for (const launch of owner.launches()) {
        const target = launch.deletionTarget;
        if (!launch.terminal || launch.reconciled || launch.effect !== "delete" || !target) continue;
        const receipt = owner.resources(true).find(r => target.kind === "image-cache" ? resourceReceiptKey(r) === target.receiptKey : r.kind === target.kind && r.id === target.id);
        if (receipt && !(await verifyResource(owner, receipt, missingContext))) owner.recordResourceAbsence(receipt);
      }
      owner.retire(await owner.proveRetirement(true));
      return { projectId, root: project.root, generation: project.generation };
    } finally {
      if (owner && project) owner.finishOperation(project);
      else db.close();
    }
  }

  static prune(storePath = accountStorePath()): ProjectReference[] {
    if (pathMissing(storePath)) return [];
    const db = openDatabase(storePath, false, false);
    try {
      return withStoreBusy(storePath, () => db.transaction(() => {
        const candidates = db.query<{ id: string; root: string }, []>("SELECT id, root FROM projects WHERE generation = 0 AND operation_token IS NULL ORDER BY root, id").all();
        const pruned: ProjectReference[] = [];
        for (const candidate of candidates) {
          if (!pathMissing(candidate.root)) continue;
          discardProject(db, candidate.id);
          pruned.push({ projectId: candidate.id, root: candidate.root });
        }
        return pruned;
      }).immediate());
    } finally { db.close(); }
  }

  /** Read-only: the refusal that a generated file causes now, as down would report it. */
  static inspectFiles(root: string, storePath = accountStorePath()): string | null {
    if (!existsSync(storePath)) return null;
    const db = openDatabase(storePath, true);
    try {
      return withStoreBusy(storePath, () => db.transaction(() => {
        const project = lookupProject(db, rootIdentity(root));
        return project && currentFileRefusal(db, project)?.message || null;
      })());
    } catch (error) {
      if (error instanceof Error && "syscall" in error) return error.message;
      throw error;
    } finally { db.close(); }
  }

  static inspect(root: string, storePath = accountStorePath()): ProjectInspection | null {
    if (!existsSync(storePath)) return null;
    const db = openDatabase(storePath, true);
    try {
      return withStoreBusy(storePath, () => db.transaction((): ProjectInspection | null => {
        const project = lookupProject(db, rootIdentity(root));
        if (!project) return null;
        const record = readAllocation(db, project);
        const params: [string, number] = [project.id, project.generation];
        const records = (table: "resources" | "launches" | "sinks" | "completions"): JsonRow[] => db.query<JsonRow, typeof params>(`SELECT receipt FROM ${table} WHERE project_id = ? AND generation = ?`).all(...params);
        const files = fileReceipts(db, project);
        // A stored refusal of a generated file can be solved since; inspectFiles judges those files now.
        const refusedFile = record?.problem?.startsWith("PATH_CHANGED:") && files.some(f => record.problem!.includes(f.target.path));
        return {
          schemaVersion: 1 as const, projectId: project.id, root: project.root, generation: project.generation,
          phase: record?.phase ?? "unallocated", problem: refusedFile ? null : record?.problem ?? null,
          operation: project.operation_token ? { token: project.operation_token, pid: project.operation_pid, startedAt: project.operation_started } : null,
          allocation: record?.allocation ?? null,
          claims: db.query<Claim, typeof params>("SELECT domain, resource, is_prefix AS prefix FROM claims WHERE project_id = ? AND generation = ? ORDER BY domain, resource").all(...params).map(c => ({ domain: c.domain, resource: c.resource, ...(c.prefix ? { prefix: true } : {}) })),
          resources: db.query<JsonRow & { deleted: number }, typeof params>("SELECT receipt, deleted FROM resources WHERE project_id = ? AND generation = ?").all(...params)
            .map(r => ({ ...BackendReceiptSchema.parse(JSON.parse(r.receipt)), deleted: r.deleted === 1 })),
          launches: records("launches").map(r => LaunchSchema.parse(JSON.parse(r.receipt))),
          files,
          sinks: records("sinks").map(r => JSON.parse(r.receipt) as unknown),
          completions: records("completions").map(r => ExecutorCompletionSchema.parse(JSON.parse(r.receipt))),
        };
      })());
    } finally { db.close(); }
  }

  get projectId(): string { return this.project.id; }
  get root(): string { return this.project.root; }
  get generation(): number { return this.project.generation; }

  private static executorGrant(db: Database, context: ExecutorContext): Extract<Launch, { phase: "granted" }> {
    if (context.leaderPid !== process.pid || context.groupId !== process.pid) throw new SiloError("Executor does not own the recorded group leader", "STALE_EXECUTOR");
    const project = db.query<ProjectRow, [string, number]>("SELECT * FROM projects WHERE retired = 0 AND id = ? AND generation = ?").get(context.projectId, context.generation);
    if (!project) throw new SiloError("Executor generation no longer exists", "STALE_EXECUTOR");
    const row = db.query<JsonRow, [string, number, string]>("SELECT receipt FROM launches WHERE project_id = ? AND generation = ? AND id = ?").get(context.projectId, context.generation, context.launchId);
    const launch = row ? LaunchSchema.parse(JSON.parse(row.receipt)) : null;
    if (launch?.phase !== "granted" || launch.leaderPid !== process.pid || launch.groupId !== context.groupId) throw new SiloError("Executor grant does not match this process", "STALE_EXECUTOR");
    return launch;
  }

  static async validateExecutorGrant(context: ExecutorContext, grant: Extract<Launch, { phase: "granted" }>): Promise<void> {
    await assertNoLegacyState(context.root);
    const storePath = accountStorePath();
    const db = openDatabase(storePath, true);
    try { withStoreBusy(storePath, () => assert.deepEqual(this.executorGrant(db, context), grant, "Executor grant differs from its durable receipt")); }
    finally { db.close(); }
  }

  /** Read-only authority check repeated by the actual executor before its final inspect. */
  static async executorImageCache(context: ExecutorContext, grant: Extract<Launch, { phase: "granted" }>): Promise<OwnedImageCache> {
    await assertNoLegacyState(context.root);
    const storePath = accountStorePath();
    const db = openDatabase(storePath, true);
    try {
      return withStoreBusy(storePath, () => {
        assert.deepEqual(this.executorGrant(db, context), grant, "Executor grant differs from its durable receipt");
        const target = grant.deletionTarget;
        if (grant.effect !== "delete" || target?.kind !== "image-cache") return cleanupRequired("executor lacks an image-cache target");
        const row = db.query<AllocationRow, [string, number]>("SELECT snapshot, phase, problem FROM allocations WHERE project_id = ? AND generation = ?").get(context.projectId, context.generation);
        if (!row) return cleanupRequired("executor allocation is absent");
        const receipt = activeImageCache(db, context.projectId, context.generation, target.receiptKey, AllocationSchema.parse(JSON.parse(row.snapshot)));
        if (resourceReceiptKey(target.receipt) !== target.receiptKey) return cleanupRequired("executor target key differs");
        assert.deepEqual(receipt, target.receipt, "Executor target differs from its active creation receipt");
        assert.deepEqual(grant.command, ["docker", "volume", "rm", receipt.name], "Executor cache command differs from receipt");
        return receipt;
      });
    } finally { db.close(); }
  }

  /** Refusal is journaled only if the parent durably granted this exact executor. */
  static async recordExecutorRefusal(context: ExecutorContext): Promise<void> {
    if (!existsSync(accountStorePath())) return;
    try { await this.recordExecutorCompletion(context, { started: false, exitCode: 77, completedAt: new Date().toISOString() }); }
    catch (error) { if (!(error instanceof SiloError && error.code === "STALE_EXECUTOR")) throw error; }
  }

  /** An executor may append its own immutable fact; it cannot change lifecycle or claims. */
  static async recordExecutorCompletion(context: ExecutorContext, result: Pick<ExecutorCompletion, "started" | "exitCode" | "completedAt">): Promise<void> {
    await assertNoLegacyState(context.root);
    const storePath = accountStorePath();
    const db = openDatabase(storePath, false, false);
    const completion = ExecutorCompletionSchema.parse({ ...context, ...result, launchId: context.launchId });
    try {
      withStoreBusy(storePath, () => db.transaction(() => {
        this.executorGrant(db, context);
        const old = db.query<JsonRow, [string, number, string]>("SELECT receipt FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?").get(context.projectId, context.generation, context.launchId);
        if (old) {
          const recorded = ExecutorCompletionSchema.parse(JSON.parse(old.receipt));
          assert.deepEqual([recorded.started, recorded.exitCode, recorded.leaderPid, recorded.groupId], [completion.started, completion.exitCode, completion.leaderPid, completion.groupId], "Executor completion is immutable");
          return;
        }
        db.query("INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)").run(context.projectId, context.generation, context.launchId, JSON.stringify(completion));
      }).immediate());
    } finally { db.close(); }
  }

  /**
   * Observes an immutable completion without waiting on a lock or requiring
   * an operation. Uses only a sole connection; multiple operations yield no
   * fact. A locked read throws, and the caller may try a later poll.
   */
  static readExecutorCompletion(key: CompletionKey): ExecutorCompletion | null {
    const connections = operationConnections.get(key.storePath);
    if (connections && connections.size > 1) return null;
    const existing = connections?.values().next().value;
    if (existing) {
      try {
        existing.exec("PRAGMA busy_timeout = 0;");
        return selectCompletion(existing, key);
      } finally { existing.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`); }
    }
    const db = openDatabase(key.storePath, true, false, 0);
    try { return selectCompletion(db, key); }
    finally { db.close(); }
  }

  /** The executor's immutable fact for one of this generation's launches, once it is durable. */
  private executorCompletion(launchId: string): ExecutorCompletion | null {
    return selectCompletion(this.db, { projectId: this.projectId, generation: this.generation, launchId });
  }

  applyCompletions(): void {
    for (const launch of this.launches()) {
      if (launch.phase !== "granted") continue;
      const completion = this.executorCompletion(launch.id);
      if (!completion) continue;
      assert.deepEqual([completion.projectId, completion.generation, completion.leaderPid, completion.groupId], [this.projectId, this.generation, launch.leaderPid, launch.groupId], "Completion provenance differs from the grant");
      this.checkpointLaunch({ ...launch, phase: "exited", started: completion.started, exitCode: completion.exitCode, reconciled: !completion.started || launch.effect === "none" });
    }
    // Completion import must be sufficient after a crash; there may be no
    // remaining object on which to execute another successful retry.
    for (const launch of this.launches()) {
      if (launch.phase === "exited" && launch.effect === "delete" && launch.exitCode === 0 && launch.deletionTarget?.kind !== "image-cache") this.reconcileDeletion(launch);
    }
  }

  recordCommandResult(result: Extract<Launch, { phase: "exited" }>): Extract<Launch, { phase: "exited" }> {
    if (this.completionJournal === "parent") { this.checkpointLaunch(result); return result; }
    this.applyCompletions();
    const recorded = this.launches().find(l => l.id === result.id);
    if (recorded?.phase !== "exited") throw new SiloError(`CLEANUP_REQUIRED: executor ${result.id} has no durable completion fact; claims retained`, "CLEANUP_REQUIRED");
    return recorded;
  }

  /** A successful repeat resolves completed deletions of the same target, never creates or unknown requests. */
  reconcileDeletion(result: Extract<Launch, { phase: "exited" }>): Extract<Launch, { phase: "exited" }> {
    this.assertMutable();
    const completed = this.launches().find(launch => launch.id === result.id);
    assert(completed?.phase === "exited" && completed.exitCode === 0 && completed.effect === "delete", "Deletion reconciliation requires a successful durable result");
    assert(completed.deletionTarget?.kind !== "image-cache", "Cache deletion reconciles only on exact receipt absence");
    // Launch rows are append-only. Only intents preceding this success can be
    // retries it resolves; a later failed request must retain its uncertainty.
    const earlier = this.db.query<JsonRow, [string, number, string, number, string]>(`SELECT receipt FROM launches
      WHERE project_id = ? AND generation = ? AND rowid <= (
        SELECT rowid FROM launches WHERE project_id = ? AND generation = ? AND id = ?)
      ORDER BY rowid`).all(this.projectId, this.generation, this.projectId, this.generation, completed.id);
    for (const row of earlier) {
      const previous = LaunchSchema.parse(JSON.parse(row.receipt));
      if (previous.phase === "exited" && previous.exitCode !== null && previous.effect === "delete" &&
        (previous.terminal || previous.id === completed.id) && previous.kind === completed.kind &&
        JSON.stringify(previous.command) === JSON.stringify(completed.command) &&
        JSON.stringify(previous.deletionTarget) === JSON.stringify(completed.deletionTarget)) {
        this.checkpointLaunch({ ...previous, reconciled: true });
      }
    }
    return { ...completed, reconciled: true };
  }

  assertCurrent(): void {
    if (this.closed) throw new SiloError("Operation has closed", "STALE_OPERATION");
    const row = this.db.query<{ generation: number; operation_token: string | null }, [string]>("SELECT generation, operation_token FROM projects WHERE id = ?").get(this.projectId);
    if (row?.operation_token !== this.token || row.generation !== this.generation) {
      throw new SiloError("STALE_OPERATION: project generation or operation changed", "STALE_OPERATION");
    }
  }

  private assertMutable(): void {
    this.assertCurrent();
    if (this.mutationState !== "active") throw new SiloError("OPERATION_SEALED: operation is proving or consuming terminal resource ownership", "OPERATION_SEALED");
  }

  current(): { allocation: Allocation; phase: LifecyclePhase; problem: string | null } | null {
    this.assertCurrent();
    return readAllocation(this.db, this.project);
  }

  private transaction<T>(run: () => T, sealed = false): T {
    this.assertCurrent();
    if (!sealed) this.assertMutable();
    return withStoreBusy(this.storePath, () => this.db.transaction(() => { this.assertCurrent(); return run(); }).immediate());
  }

  excludedPorts(): Set<number> {
    this.assertCurrent();
    const claimed = this.db.query<{ resource: string }, [string, number]>("SELECT resource FROM claims WHERE domain = 'host-port' AND NOT (project_id = ? AND generation = ?)").all(this.projectId, this.generation).map(r => Number(r.resource));
    const slotted = hasSlotTables(this.db) ? this.db.query<{ port: number }, []>("SELECT port FROM slot_ports").all().map(r => r.port) : [];
    return new Set([...claimed, ...slotted]);
  }

  private insertClaim(claim: Claim, generation: number): void {
    const conflict = this.db.query<{ resource: string; root: string }, [string, string, string, number, string, string]>(
      `SELECT resource, root FROM claims JOIN projects ON projects.id = claims.project_id
       WHERE domain = ? AND (resource = ? OR (is_prefix = 1 AND substr(?, 1, length(resource)) = resource)
       OR (? = 1 AND substr(resource, 1, length(?)) = ?)) LIMIT 1`,
    ).get(claim.domain, claim.resource, claim.resource, claim.prefix ? 1 : 0, claim.resource, claim.resource);
    // Host ports are one domain across generation claims and slot port blocks.
    const slotHolder = claim.domain === "host-port" && hasSlotTables(this.db)
      ? this.db.query<{ root: string }, [number]>("SELECT json_extract(slot_runs.receipt, '$.root') AS root FROM slot_ports JOIN slot_runs ON slot_runs.id = slot_ports.run_id WHERE port = ?").get(Number(claim.resource))
      : null;
    if (conflict || slotHolder) {
      const owner = conflict?.root ?? `a slot run in ${slotHolder!.root}`;
      const code = claim.domain === "host-port" ? "PORT_CLAIM_CONFLICT" : claim.domain === "file-target" ? "PATH_CONFLICT" : "NAME_CONFLICT";
      throw new SiloError(`${code}: ${claim.domain}/${claim.resource} belongs to ${owner}; choose another name or output.`, code, { details: { owner, resource: claim } });
    }
    this.db.query("INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES (?, ?, ?, ?, ?)").run(claim.domain, claim.resource, this.projectId, generation, claim.prefix ? 1 : 0);
  }

  /** Commits the complete snapshot and all claims, or leaves the prior generation intact. */
  async allocate(allocation: Allocation, claims: Claim[], targets: { role: FileRole; target: FileTarget }[]): Promise<void> {
    this.assertMutable();
    this.mutationState = "allocating";
    try {
      if (this.current()) await this.verifyTerminalResources();
      this.commitAllocation(allocation, claims, targets);
    } finally { this.mutationState = "active"; }
  }

  private commitAllocation(allocation: Allocation, claims: Claim[], targets: { role: FileRole; target: FileTarget }[]): void {
    if (claims.length + targets.length > MAX_CLAIMS) throw new SiloError("Allocation exceeds claim limit", "INVALID_CONFIG");
    const previous = this.current();
    if (previous) {
      if (this.resources().length > 0 || this.launches().some(l => !l.terminal || !l.reconciled)) {
        throw new SiloError("CLEANUP_REQUIRED: stop and reconcile retained resources before changing this generation", "CLEANUP_REQUIRED");
      }
    }
    const generation = this.db.query<{ next: number }, [string]>("SELECT coalesce(max(generation), 0) + 1 AS next FROM allocations WHERE project_id = ?").get(this.projectId)!.next;
    if (!Number.isSafeInteger(generation)) throw new SiloError("Allocation generation limit reached", "STORE_FULL");
    const receipts = targets.map(({ role, target }): FileReceipt => {
      this.protectStoreTarget(target);
      const recorded = this.fileReceipt(role);
      const follows = role !== "config" && recorded?.target.path === target.path;
      const old = follows ? this.followFile(role, false) : recorded;
      if (old && (old.target.key !== target.key || old.target.path !== target.path)) {
        throw (follows ? this.fileProblem(old) : null)
          ?? new SiloError(`PATH_CONFLICT: ${role} target changed; down --clean uses its recorded target. Clean before reallocating.`, "PATH_CONFLICT");
      }
      const identity = fileIdentity(target.path);
      if (role === "config") {
        if (identity === null) throw new SiloError(`Config disappeared: ${target.path}`, "PATH_CHANGED");
        return { role, target, published: { identity, hash: digest(readFileSync(target.path)), generation }, pending: null };
      }
      if (!old && identity !== null) {
        throw new SiloError(`PATH_CONFLICT: unreceipted file exists: ${target.path}. Inspect its owner; silo will not overwrite or delete it.`, "PATH_CONFLICT");
      }
      return { role, target, published: old?.published ?? null, pending: null };
    });
    const rootBirthtimeNs = allocation.rootBirthtimeNs ?? (() => {
      const birth = statSync(this.project.root, { bigint: true }).birthtimeNs;
      return birth > 0n ? String(birth) : undefined;
    })();
    const persistedAllocation: Allocation = rootBirthtimeNs === undefined ? allocation : { ...allocation, rootBirthtimeNs };
    this.transaction(() => {
      if (previous) {
        this.releaseGenerationClaims(receipts);
      }
      this.db.query("INSERT INTO allocations (project_id, generation, snapshot, phase) VALUES (?, ?, ?, 'reserved')").run(this.projectId, generation, JSON.stringify(AllocationSchema.parse(persistedAllocation)));
      for (const claim of claims) this.insertClaim(claim, generation);
      for (const receipt of receipts) {
        this.insertClaim({ domain: "file-target", resource: receipt.target.key }, generation);
        this.db.query("INSERT INTO files (project_id, generation, role, receipt) VALUES (?, ?, ?, ?)").run(this.projectId, generation, receipt.role, JSON.stringify(receipt));
      }
      this.db.query("UPDATE projects SET generation = ? WHERE id = ? AND operation_token = ? AND generation = ?").run(generation, this.projectId, this.token, this.generation);
    }, true);
    this.project = { ...this.project, generation };
  }

  fileReceipt(role: FileRole): FileReceipt | null {
    this.assertCurrent();
    const row = this.db.query<JsonRow, [string, number, string]>("SELECT receipt FROM files WHERE project_id = ? AND generation = ? AND role = ?").get(this.projectId, this.generation, role);
    return row ? FileReceiptSchema.parse(JSON.parse(row.receipt)) : null;
  }

  prepareTarget(base: string, relative: string, role: FileRole | "sink"): FileTarget {
    this.assertMutable();
    if (role !== "sink" && role !== "config" && this.fileReceipt(role)?.target.path === path.resolve(base, relative)) this.followFile(role, true);
    return prepareFileTarget(base, relative, role, this.protectedDirectories);
  }

  private checkpointFile(receipt: FileReceipt): void {
    this.transaction(() => {
      const old = this.fileReceipt(receipt.role);
      if (!old || old.target.key !== receipt.target.key || old.target.path !== receipt.target.path) throw new SiloError("File receipt changed", "STALE_OPERATION");
      this.db.query("UPDATE files SET receipt = ? WHERE project_id = ? AND generation = ? AND role = ?").run(JSON.stringify(FileReceiptSchema.parse(receipt)), this.projectId, this.generation, receipt.role);
    }, true);
  }

  private fileProblem(receipt: FileReceipt): SiloError | null {
    const problem = fileRefusal(this.db, this.project, receipt, this.rootProved);
    if (problem === null) this.rootProved = true;
    return problem;
  }

  private refreshFileTargets(): void {
    this.transaction(() => refreshProvenProject(this.db, this.project, this.project.physical_root), true);
  }

  /** Clears a proved deletion and finds the file's folder by its path again; throws when the deletion is not proved. */
  private followFile(role: Exclude<FileRole, "config">, create: boolean): FileReceipt {
    const current = (): FileReceipt => this.fileReceipt(role)!;
    if (inspectFileParent(current().target).status !== "ok") this.refreshFileTargets();
    const receipt = current();
    const { status } = inspectFileParent(receipt.target);
    const finishesDelete = receipt.pending?.action === "delete" && status === "ok";
    const recorded = receipt.published !== null || receipt.pending !== null;
    if (isGone(receipt) && !finishesDelete && (recorded || (create && status === "missing"))) {
      const problem = this.fileProblem(receipt);
      if (problem) throw problem;
      if (recorded) this.checkpointFile({ ...receipt, published: null, pending: null });
      if (create && status === "missing") {
        prepareFileTarget(receipt.target.base, path.relative(receipt.target.base, receipt.target.path), role, this.protectedDirectories);
        this.refreshFileTargets();
      }
    }
    return current();
  }

  file(role: Exclude<FileRole, "config">): OwnedFile {
    const generation = this.generation;
    const initialReceipt = this.fileReceipt(role);
    if (!initialReceipt) throw new SiloError(`No owned ${role} target in this allocation`, "PATH_CONFLICT");
    const assertCurrent = () => {
      this.assertCurrent();
      if (this.generation !== generation) throw new SiloError("File capability belongs to an earlier generation", "STALE_OPERATION");
    };
    const authority: FileAuthority = {
      [FILE_AUTHORITY]: true, projectId: this.projectId, generation,
      assertCurrent,
      assertPublishing: () => { assertCurrent(); this.assertMutable(); },
      assertRemoving: () => {
        assertCurrent();
        if (this.mutationState === "allocating" || this.mutationState === "proving-retirement") throw new SiloError("File mutation is sealed during resource proof", "OPERATION_SEALED");
      },
      receipt: () => { assertCurrent(); return this.fileReceipt(role)!; },
      checkpoint: next => {
        assertCurrent();
        const current = this.fileReceipt(role)!;
        assert(next.role === role && next.target.key === current.target.key && next.target.path === initialReceipt.target.path, "Owned file target and role are immutable");
        this.checkpointFile(next);
      },
      follow: create => { assertCurrent(); return this.followFile(role, create); },
      problem: () => { assertCurrent(); return this.fileProblem(this.fileReceipt(role)!); },
    };
    return new OwnedFile(authority);
  }

  launches(): Launch[] {
    this.assertCurrent();
    return this.db.query<JsonRow, [string, number]>("SELECT receipt FROM launches WHERE project_id = ? AND generation = ?").all(this.projectId, this.generation).map(r => LaunchSchema.parse(JSON.parse(r.receipt)));
  }

  resourceClaims(): Claim[] {
    this.assertCurrent();
    return this.db.query<Claim, [string, number]>("SELECT domain, resource, is_prefix AS prefix FROM claims WHERE project_id = ? AND generation = ?").all(this.projectId, this.generation).map(c => ({ domain: c.domain, resource: c.resource, ...(c.prefix ? { prefix: true } : {}) }));
  }

  planLaunch(input: Pick<Launch, "kind" | "command" | "effect"> & { deletionTarget?: DockerDeletionTarget }): Extract<Launch, { phase: "planned" }> {
    assert(input.deletionTarget === undefined || input.effect === "delete", "Only a deletion may carry a deletion target");
    assert(!input.deletionTarget || input.deletionTarget.kind === "container" || input.deletionTarget.kind === "network", "Generic launch planning excludes cache targets");
    const { kind, command, effect, deletionTarget } = input;
    return this.insertLaunch({ kind, command, effect, ...(deletionTarget ? { deletionTarget } : {}) });
  }

  planImageCacheCreation(): Extract<Launch, { phase: "planned" }> {
    const cluster = this.current()?.allocation.state.identity.k3dClusterName;
    if (!cluster || !this.current()?.allocation.engine) return cleanupRequired("cache creation requires a recorded cluster and engine");
    const creation = { token: randomUUID(), cluster, name: `k3d-${cluster}-images` };
    const launch = this.insertLaunch({ kind: "k3d-image-cache-create", effect: "create", cacheCreation: creation,
      command: ["docker", "volume", "create", "--label", `io.silo.project=${this.projectId}`,
        "--label", `io.silo.generation=${this.generation}`, "--label", `k3d.cluster=${cluster}`,
        "--label", `io.silo.creation=${creation.token}`, creation.name] });
    this.cacheCreations.add(launch.id);
    return launch;
  }

  authorizeImageCacheDeletion(receiptKey: string): CacheDeletionCapability {
    return this.transaction(() => {
      activeImageCache(this.db, this.projectId, this.generation, receiptKey, this.current()!.allocation);
      const capability: CacheDeletionCapability = { [CACHE_AUTHORITY]: true };
      this.cacheCapabilities.set(capability, { key: receiptKey, generation: this.generation, token: this.token });
      return capability;
    });
  }

  planImageCacheDeletion(capability: CacheDeletionCapability): Extract<Launch, { phase: "planned" }> {
    return this.transaction(() => {
      const binding = this.cacheCapabilities.get(capability);
      if (!binding || binding.generation !== this.generation || binding.token !== this.token) return cleanupRequired("cache capability belongs to another operation");
      const receipt = activeImageCache(this.db, this.projectId, this.generation, binding.key, this.current()!.allocation);
      return this.insertLaunch({ kind: "owned-image-cache-delete", effect: "delete", command: ["docker", "volume", "rm", receipt.name],
        deletionTarget: { kind: "image-cache", receiptKey: binding.key, receipt } });
    });
  }

  private insertLaunch(input: Pick<Launch, "kind" | "command" | "effect" | "deletionTarget" | "cacheCreation">): Extract<Launch, { phase: "planned" }> {
    const launch: Extract<Launch, { phase: "planned" }> = { ...input, id: randomUUID(), phase: "planned", reconciled: false, terminal: false, supervisorPid: null, leaderPid: null, groupId: null, supervisorIdentity: null, exitCode: null };
    this.transaction(() => {
      if (this.launches().length >= MAX_LAUNCHES) {
        // Only facts whose processes and effects are resolved can be discarded.
        // Resource/mount history is independent and remains available for audit.
        for (const old of this.launches().filter(l => l.terminal && l.reconciled)) {
          this.db.query("DELETE FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?").run(this.projectId, this.generation, old.id);
          this.db.query("DELETE FROM launches WHERE project_id = ? AND generation = ? AND id = ?").run(this.projectId, this.generation, old.id);
        }
      }
      if (this.launches().length >= MAX_LAUNCHES) throw new SiloError("Launch capacity is occupied by unresolved processes or effects; inspect status and reconcile their exact targets", "STORE_FULL");
      this.db.query("INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, ?, ?, ?)").run(this.projectId, this.generation, launch.id, JSON.stringify(LaunchSchema.parse(launch)));
    });
    return launch;
  }

  checkpointLaunch(launch: Launch): void {
    this.assertMutable();
    this.storeLaunch(launch);
  }

  private storeLaunch(launch: Launch): void {
    this.transaction(() => {
      const old = this.launches().find(l => l.id === launch.id);
      if (!old) throw new SiloError("Launch intent no longer belongs to this operation", "STALE_OPERATION");
      const transitions = { planned: ["planned", "granted", "cancelled"], granted: ["granted", "exited", "resolved"], exited: ["exited"], cancelled: ["cancelled"], resolved: ["resolved"] };
      assert(transitions[old.phase].includes(launch.phase), `Invalid launch transition: ${old.phase} -> ${launch.phase}`);
      assert.deepEqual([launch.kind, launch.effect, launch.command, launch.deletionTarget, launch.cacheCreation], [old.kind, old.effect, old.command, old.deletionTarget, old.cacheCreation], "Launch identity is immutable");
      if (old.phase === "planned" && launch.phase === "granted" && launch.deletionTarget?.kind === "image-cache") {
        const target = launch.deletionTarget;
        const receipt = activeImageCache(this.db, this.projectId, this.generation, target.receiptKey, this.current()!.allocation);
        assert.deepEqual(receipt, target.receipt, "Cache grant requires the unchanged active creation receipt");
      }
      if (old.phase !== "planned") assert.deepEqual(
        [launch.supervisorPid, launch.leaderPid, launch.groupId, launch.supervisorIdentity],
        [old.supervisorPid, old.leaderPid, old.groupId, old.supervisorIdentity], "Executor identity is immutable",
      );
      if (launch.terminal && !old.terminal && !this.launchIsAbsent(launch)) {
        throw new SiloError("CLEANUP_REQUIRED: executor terminal proof is unavailable", "CLEANUP_REQUIRED");
      }
      const next = { ...launch, terminal: old.terminal || launch.terminal, reconciled: old.reconciled || launch.reconciled };
      const result = this.db.query("UPDATE launches SET receipt = ? WHERE project_id = ? AND generation = ? AND id = ?").run(JSON.stringify(LaunchSchema.parse(next)), this.projectId, this.generation, launch.id);
      if (result.changes !== 1) throw new SiloError("Launch intent no longer belongs to this operation", "STALE_OPERATION");
    }, true);
  }

  private launchIsAbsent(launch: Launch): boolean {
    if (launch.phase === "planned" || launch.phase === "cancelled") return true;
    return launch.supervisorPid !== null && launch.groupId !== null &&
      processAbsent(launch.supervisorPid) && processAbsent(-launch.groupId);
  }

  /** Terminal proof is monotonic: a later reuse of a numeric PID is not this executor. */
  markLaunchTerminal(id: string): void {
    this.assertMutable();
    const launch = this.launches().find(l => l.id === id);
    if (!launch) throw new SiloError("Launch intent not found", "STALE_OPERATION");
    this.proveLaunchTerminal(launch);
  }

  private assertLaunchAbsent(launch: Launch): void {
    if (!launch.terminal && !this.launchIsAbsent(launch)) {
      throw new SiloError(`CLEANUP_REQUIRED: recorded executor ${launch.id} is live or unknown`, "CLEANUP_REQUIRED");
    }
  }

  private proveLaunchTerminal(launch: Launch): void {
    if (launch.terminal) return;
    this.assertLaunchAbsent(launch);
    if (launch.phase === "planned") this.storeLaunch({ ...launch, phase: "cancelled", terminal: true, reconciled: true });
    else this.storeLaunch({ ...launch, terminal: true });
  }

  resources(includeDeleted = false): BackendReceipt[] {
    this.assertCurrent();
    return this.db.query<JsonRow, [string, number, number]>("SELECT receipt FROM resources WHERE project_id = ? AND generation = ? AND (? = 1 OR deleted = 0)").all(this.projectId, this.generation, includeDeleted ? 1 : 0).map(r => BackendReceiptSchema.parse(JSON.parse(r.receipt)));
  }

  recordResources(resources: ObservedBackendReceipt[]): void {
    if (resources.length > MAX_CLAIMS) throw new SiloError("Too many backend resources", "STORE_FULL");
    this.transaction(() => {
      for (const resource of resources) {
        assert(!isOwnedImageCache(resource), "Generic observations cannot confer cache creation authority");
        const sameName = this.resources().find(r => r.kind === resource.kind && r.name === resource.name);
        if (sameName && isOwnedImageCache(sameName)) {
          if (!matchesResource(sameName, resource)) return cleanupRequired(`owned cache identity changed: ${resource.name}`);
          continue;
        }
        this.insertResource(resource);
      }
    });
  }

  /** Only a successful direct creator with a durable fact can issue this receipt. */
  recordImageCacheCreation(launchId: string, observed: ObservedBackendReceipt): OwnedImageCache {
    return this.transaction(() => {
      const launch = this.launches().find(l => l.id === launchId);
      const fact = this.executorCompletion(launchId);
      if (!this.cacheCreations.has(launchId) || launch?.phase !== "exited" || launch.reconciled || !launch.started || launch.exitCode !== 0 || launch.effect !== "create" ||
        !launch.cacheCreation || !fact?.started || fact.exitCode !== 0) return cleanupRequired("cache creator has no successful durable completion");
      const allocation = this.current()!.allocation;
      const creation = launch.cacheCreation;
      if (observed.kind !== "volume" || observed.authority !== "observed" || observed.source !== "k3d" ||
        observed.name !== creation.name || observed.id !== creation.name || !observed.createdAt ||
        creation.cluster !== allocation.state.identity.k3dClusterName || !allocation.engine ||
        observed.labels["io.silo.project"] !== this.projectId || observed.labels["io.silo.generation"] !== String(this.generation) ||
        observed.labels["k3d.cluster"] !== creation.cluster || observed.labels["io.silo.creation"] !== creation.token) {
        return cleanupRequired(`direct cache creation result differs: ${observed.name}`);
      }
      const receipt = OwnedImageCacheSchema.parse({ ...observed, authority: "owned-image-cache", purpose: "k3d-image-cache",
        creationToken: creation.token, projectId: this.projectId, generation: this.generation, cluster: creation.cluster, engine: allocation.engine });
      this.insertResource(receipt);
      this.cacheCreations.delete(launchId);
      return receipt;
    });
  }

  private insertResource(resource: BackendReceipt): void {
    const claimed = this.resourceClaims().some(c => c.domain === resource.kind && (c.resource === resource.name || (c.prefix && resource.name.startsWith(c.resource))));
    if (!claimed) throw new SiloError(`NAME_CONFLICT: resource lies outside this allocation's claims: ${resource.name}`, "NAME_CONFLICT");
    const key = resourceReceiptKey(resource);
    const sameName = this.resources().find(r => r.kind === resource.kind && r.name === resource.name);
    if (sameName && resourceReceiptKey(sameName) !== key) {
      if (isOwnedImageCache(sameName) || isOwnedImageCache(resource)) return cleanupRequired(`live cache identity changed: ${resource.name}`);
      throw new SiloError(`NAME_CONFLICT: live resource identity changed: ${resource.kind}/${resource.name}`, "NAME_CONFLICT");
    }
    const old = this.resources(true).find(r => resourceReceiptKey(r) === key || (r.kind !== "volume" && r.kind === resource.kind && r.id === resource.id));
    if (old && (old.name !== resource.name || old.createdAt !== resource.createdAt || !this.resources().some(r => resourceReceiptKey(r) === resourceReceiptKey(old)))) {
      throw new SiloError(`NAME_CONFLICT: resource identity changed or reappeared: ${resource.kind}/${resource.name}`, "NAME_CONFLICT");
    }
    if (!old) this.db.query("INSERT INTO resources (project_id, generation, kind, name, id, created_at, receipt_key, receipt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(this.projectId, this.generation, resource.kind, resource.name, resource.id, resource.createdAt, key, JSON.stringify(BackendReceiptSchema.parse(resource)));
  }

  /** The backend must first prove this exact identity absent on the allocation's engine. */
  recordResourceAbsence(resource: BackendReceipt): void {
    this.transaction(() => {
      const key = resourceReceiptKey(resource);
      const stored = this.resources(true).find(r => resourceReceiptKey(r) === key);
      assert.deepEqual(stored, resource, "Absence must consume this generation's exact receipt");
      if (resource.kind !== "volume" || isOwnedImageCache(resource)) {
        for (const launch of this.launches()) {
          const target = launch.deletionTarget;
          const matches = target?.kind === "image-cache" ? target.receiptKey === key && resourceReceiptKey(target.receipt) === key :
            target?.kind === resource.kind && target.id === resource.id;
          if (!launch.terminal || launch.effect !== "delete" || !matches || !target) continue;
          if (launch.phase === "exited") this.checkpointLaunch({ ...launch, reconciled: true });
          else if (launch.phase === "granted") this.checkpointLaunch({ ...launch, phase: "resolved", effect: "delete", deletionTarget: target,
            resolution: "target-absent", terminal: true, reconciled: true });
        }
      }
      const updated = this.db.query("UPDATE resources SET deleted = 1 WHERE project_id = ? AND generation = ? AND receipt_key = ?").run(this.projectId, this.generation, key);
      assert.equal(updated.changes, 1, "Absence must tombstone one exact receipt");
    });
  }

  update(allocation: Allocation, phase: LifecyclePhase, problem: string | null = null): void {
    this.transaction(() => {
      const result = this.db.query("UPDATE allocations SET snapshot = ?, phase = ?, problem = ? WHERE project_id = ? AND generation = ?").run(JSON.stringify(AllocationSchema.parse(allocation)), phase, problem, this.projectId, this.generation);
      if (result.changes !== 1) throw new SiloError("Allocation no longer belongs to this operation", "STALE_OPERATION");
    });
  }

  noteFailure(error: unknown): void {
    if (this.signal?.aborted) return; // The command scope records interruption across acquisition gaps.
    const problem = (error instanceof Error ? error.message : String(error)).slice(0, 4096);
    this.transaction(() => {
      this.db.query("UPDATE allocations SET phase = 'cleanup-required', problem = ? WHERE project_id = ? AND generation = ?").run(problem, this.projectId, this.generation);
    }, true);
  }

  appendGithubEnv(file: string, content: string): void { appendSink(this, file, content); }

  claimSink(target: FileTarget): void {
    this.transaction(() => {
      this.protectStoreTarget(target);
      this.insertClaim({ domain: "file-target", resource: target.key }, this.generation);
      this.db.query("INSERT INTO sinks (project_id, generation, target_key, receipt) VALUES (?, ?, ?, ?)").run(this.projectId, this.generation, target.key, JSON.stringify({ target, state: "append-uncertain", operation: this.token }));
    });
  }

  completeSink(target: FileTarget): void {
    this.transaction(() => {
      this.db.query("DELETE FROM sinks WHERE project_id = ? AND generation = ? AND target_key = ?").run(this.projectId, this.generation, target.key);
      this.db.query("DELETE FROM claims WHERE domain = 'file-target' AND resource = ? AND project_id = ? AND generation = ?").run(target.key, this.projectId, this.generation);
    });
  }

  protectStoreTarget(target: FileTarget): void {
    for (const suffix of ["", "-journal", "-wal", "-shm"]) {
      const protectedTarget = prepareFileTarget(path.dirname(this.storePath), path.basename(this.storePath) + suffix, "config");
      if (target.key === protectedTarget.key) throw new SiloError(`PATH_CONFLICT: lease-store control target: ${target.path}`, "PATH_CONFLICT");
    }
  }

  private async verifyTerminalResources(missingRoot = false): Promise<void> {
    this.assertCurrent();
    const launches = this.launches();
    for (const launch of launches) {
      if (missingRoot) this.assertLaunchAbsent(launch);
      else this.proveLaunchTerminal(launch);
    }
    const remainingResources = this.resources();
    const unresolvedLaunches = launches.filter(l => l.phase === "granted" || (l.phase === "exited" && !l.reconciled));
    if (remainingResources.length > 0 || unresolvedLaunches.length > 0) {
      const parts: string[] = [];
      if (remainingResources.length > 0) parts.push(`Docker resources remain: ${remainingResources.map(r => `${r.kind}/${r.name} (${r.id})`).join(", ")}`);
      if (unresolvedLaunches.length > 0) parts.push(`unresolved launches remain: ${unresolvedLaunches.map(l => `${l.kind}/${l.id}`).join(", ")}`);
      throw new SiloError(`CLEANUP_REQUIRED: ${parts.join("; ")}. Remove the listed Docker resources or resolve the launch before retrying.`, "CLEANUP_REQUIRED");
    }
    const { proveBackendAbsent } = await import("../backends/ownership");
    await proveBackendAbsent(this, missingRoot ? { root: process.cwd() } : this);
    const current = this.current();
    for (const port of Object.values(current?.allocation.state.ports ?? {})) {
      if (!(await this.listenerProbe(port))) throw new SiloError(`CLEANUP_REQUIRED: declared port ${port} still has a TCP or UDP listener; no listener was stopped`, "CLEANUP_REQUIRED");
    }
    this.assertCurrent();
  }

  /** Seals backend mutation before any snapshot cleanup can consume the proof. */
  prepareRetirement(): Promise<RetirementProof> {
    return this.proveRetirement(false);
  }

  private async proveRetirement(missingRoot: boolean): Promise<RetirementProof> {
    this.assertMutable();
    this.mutationState = "proving-retirement";
    try {
      await this.verifyTerminalResources(missingRoot);
      if (!missingRoot && this.generation > 0 && verifyRootContinuity(this.db, this.project, rootIdentity(this.project.root)).ok) this.rootProved = true;
      this.mutationState = "retiring";
      return new RetirementProof(this, this.generation, this.token, missingRoot);
    } catch (error) { this.mutationState = "active"; throw error; }
  }

  /** Only a terminal, resource-free owner may retire its complete claim set. */
  retire(proof: RetirementProof): void {
    proof.assertFor(this);
    if (this.mutationState !== "retiring") throw new SiloError("Retirement proof has already been consumed", "STALE_OPERATION");
    this.transaction(() => {
      if (proof.missingRoot) assertRootMissing(this.project);
      this.releaseGenerationClaims([], proof.missingRoot);
      discardProject(this.db, this.projectId);
    }, true);
    this.close();
  }

  /** A generation may release claims only after every file obligation is discharged or transferred. */
  private releaseGenerationClaims(transfers: readonly FileReceipt[], missingRoot = false): void {
    if (this.db.query<{ count: number }, [string, number]>("SELECT count(*) AS count FROM sinks WHERE project_id = ? AND generation = ?").get(this.projectId, this.generation)!.count > 0) {
      throw new SiloError("CLEANUP_REQUIRED: interrupted CI append remains uncertain; sink and generation claims retained. Inspect the runner file with its owner; silo cannot undo or replay an uncertain append.", "CLEANUP_REQUIRED");
    }
    const receipts = this.db.query<JsonRow, [string, number]>("SELECT receipt FROM files WHERE project_id = ? AND generation = ?").all(this.projectId, this.generation).map(r => FileReceiptSchema.parse(JSON.parse(r.receipt)));
    for (const receipt of receipts) {
      if (receipt.role === "config") continue;
      if (missingRoot) {
        const pending = receipt.pending;
        const occupied = [receipt.target.path, ...(pending?.action === "publish" ? [pending.temporary] : [])].find(file => !pathMissing(file));
        if (occupied !== undefined) {
          throw new SiloError(`CLEANUP_REQUIRED: snapshot file still exists at ${occupied}; claims retained`, "CLEANUP_REQUIRED");
        }
        continue;
      }
      const next = transfers.find(file => file.role === receipt.role);
      if (next) {
        assert(next.target.key === receipt.target.key && next.target.path === receipt.target.path, "Transferred file target is immutable");
        this.file(receipt.role).verify();
        assert.deepEqual(next.published, receipt.published, "Transferred snapshot retains its receipt");
        assert(next.pending === null, "Only completed snapshots can transfer");
      } else if (receipt.published || receipt.pending || !pathMissing(receipt.target.path)) {
        throw new SiloError(`CLEANUP_REQUIRED: ${receipt.role} file ${receipt.target.path} is still recorded for this project. Run silo down --clean before removing its role.`, "CLEANUP_REQUIRED");
      }
    }
    this.db.query("DELETE FROM claims WHERE project_id = ? AND generation = ?").run(this.projectId, this.generation);
  }

  finish(): void {
    this.finishOperation(null);
  }

  private finishOperation(previous: OperationRecord | null): void {
    if (this.closed) return;
    try {
      this.transaction(() => {
        this.sealedInterruptionRow = this.interruptionRow();
        this.db.query("UPDATE projects SET operation_token = ?, operation_pid = ?, operation_started = ? WHERE id = ? AND generation = ? AND operation_token = ?")
          .run(previous?.operation_token ?? null, previous?.operation_pid ?? null, previous?.operation_started ?? null, this.projectId, this.generation, this.token);
      }, true);
    } finally { this.close(); }
  }

  private close(): void {
    this.closed = true;
    const connections = operationConnections.get(this.storePath);
    connections?.delete(this.db);
    if (connections?.size === 0) operationConnections.delete(this.storePath);
    this.db.close();
  }
}
