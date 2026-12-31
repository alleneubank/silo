import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { SiloError } from '../utils/errors'
import {
  AllocationSchema,
  ExecutorCompletionSchema,
  FileReceiptSchema,
  LaunchSchema,
} from './lease_types'
import type {
  Allocation,
  Claim,
  Engine,
  ExecutorCompletion,
  ExecutorContext,
  FileReceipt,
  Launch,
  Lifecycle,
  LifecyclePhase,
  RunningLaunch,
} from './lease_types'
import { allocationOfRelease14, fileOfRelease14, launchOfRelease14 } from './release_1_4'
import { lifecyclePhase, type LaunchState } from './lifecycle'
import { observeProcesses } from './launch_processes'
import {
  fileIdentity,
  fileMissing,
  isSameTarget,
  prepareFileTarget,
  type FileRole,
  type FileTarget,
} from './file_target'
import { foreignFile, GeneratedFile, readOccupant } from './generated_file'
import {
  assertNoLegacyState,
  legacyRegistryDirectories,
  type findLegacyState,
} from './legacy_check'
import { accountStorePath } from './allocation_domain'
import { STORE_BUSY_TIMEOUT_MS } from './constants'
import { probeProcess } from './process_identity'
import { KILL_SETTLE_MS, waitUntil } from './process_group'
import { OperationInterrupts } from '../utils/interrupt'

const MAX_PROJECTS = 10_000
const MAX_CLAIMS = 4096
const MAX_LAUNCHES = 1024
/** The released 1.0.0 format. Project-only use creates and keeps stores at this format. */
const FORMAT_WITHOUT_SLOTS = 3
/** Format 3 plus the slot tables, added by the first slot run on the host. */
const FORMAT_WITH_SLOTS = 4
const APPLICATION_ID = 0x53494c4f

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
`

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
`

type ProjectRow = {
  id: string
  root: string
  digest: string
  physical_root: string
  generation: number
  operation_token: string | null
  operation_pid: number | null
  operation_started: string | null
}
type ProjectReference = { projectId: string; root: string }
type AllocatedProjectReference = ProjectReference & { generation: number }
type AllocationRow = { snapshot: string; problem: string | null }
type JsonRow = { receipt: string }

// A failed nonblocking read on a peer connection can leave an existing
// Bun/SQLite connection unusable on Darwin. Poll only through a sole connection.
// Registration, polling and close are synchronous so polls see whole lifetimes.
const operationConnections = new Map<string, Set<Database>>()

/** The immutable identity of one launch's completion fact, which outlives any operation. */
export type CompletionKey = {
  storePath: string
  projectId: string
  generation: number
  launchId: string
}

const selectCompletion = (
  db: Database,
  key: Omit<CompletionKey, 'storePath'>,
): ExecutorCompletion | null => {
  const row = db
    .query<JsonRow, [string, number, string]>(
      'SELECT receipt FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?',
    )
    .get(key.projectId, key.generation, key.launchId)
  return row ? ExecutorCompletionSchema.parse(JSON.parse(row.receipt)) : null
}

export const digest = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex')

/** Only ESRCH proves absence. Permission failures and recycled live PIDs retain claims. */
export const processAbsent = (pidOrGroup: number): boolean => probeProcess(pidOrGroup) === 'absent'

export const problemText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 4096)

type RootIdentity = { canonical: string; hash: string }

const rootIdentity = (root: string): RootIdentity => {
  const canonical = realpathSync(root)
  if (!statSync(canonical).isDirectory())
    throw new SiloError(`Project root is not a directory: ${canonical}`, 'INVALID_ROOT')
  return { canonical, hash: digest(canonical) }
}

/** The column held disk and folder numbers up to silo 1.4, which refuses a project stored like this. */
const pathIdentity = (rootDigest: string): string => `path:${rootDigest}`

/** The file has no content: its creator has not committed the schema, or was killed before it did. */
class StoreNotCreatedError extends Error {}

const databaseVersion = (db: Database, create: boolean): number => {
  const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version
  const application = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
    .application_id
  const known = version === FORMAT_WITH_SLOTS || version === FORMAT_WITHOUT_SLOTS
  if (version !== 0 && (!known || application !== APPLICATION_ID))
    throw new Error('Unrecognized lease-store schema or application')
  if (!create && db.query<{ page_count: number }, []>('PRAGMA page_count').get()!.page_count === 0)
    throw new StoreNotCreatedError('The lease store has no content yet')
  if (
    version === 0 &&
    (!create ||
      application !== 0 ||
      db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
        )
        .get()!.count !== 0)
  )
    throw new Error('Unrecognized database at lease-store path')
  return version
}

/** A format-3 store has no slot tables and therefore holds no slot run or slot port block. */
export const hasSlotTables = (db: Database): boolean =>
  databaseVersion(db, false) === FORMAT_WITH_SLOTS

const isSqliteBusy = (error: unknown): boolean =>
  error instanceof Error &&
  (('code' in error && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) ||
    error.message.includes('database is locked'))

export const withStoreBusy = <T>(storePath: string, run: () => T): T => {
  try {
    return run()
  } catch (error) {
    if (isSqliteBusy(error)) {
      throw new SiloError(
        `LEASE_STORE_UNAVAILABLE: cannot open ${storePath}; allocation refused`,
        'LEASE_STORE_UNAVAILABLE',
        { cause: error },
      )
    }
    throw error
  }
}

/**
 * `withSlots` is the one upgrade: only a slot run adds the slot tables to a
 * format-3 store. Project lifecycle commands leave a format-3 store at format
 * 3, so 1.0.0 clients sharing the host keep working until the first slot run.
 */
export const openDatabase = (
  storePath: string,
  readonly: boolean,
  create = !readonly,
  busyTimeoutMs = STORE_BUSY_TIMEOUT_MS,
  withSlots = false,
): Database => {
  let connection: Database | undefined
  try {
    if (!readonly) {
      if (create) mkdirSync(path.dirname(storePath), { recursive: true })
      if (existsSync(storePath)) fileIdentity(storePath)
    }
    // A reader may have to roll back a crashed writer's journal, which SQLite
    // refuses on a read-only connection. query_only still refuses its writes.
    const db = new Database(storePath, { readwrite: true, create, strict: true })
    connection = db
    db.exec(
      `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA synchronous = FULL; PRAGMA query_only = ${readonly ? 'ON' : 'OFF'};`,
    )
    // One transaction, so that a store another process is creating reads as absent or complete.
    const initialVersion = db.transaction(() => databaseVersion(db, create))()
    if (!readonly) {
      const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode
      if (mode?.toLowerCase() !== 'delete') db.exec('PRAGMA journal_mode = DELETE;')
      if (initialVersion === 0 || (withSlots && initialVersion !== FORMAT_WITH_SLOTS)) {
        db.transaction(() => {
          const version = databaseVersion(db, create)
          if (version === 0) db.exec(SCHEMA)
          // Clients that know only format 3 then refuse the store instead of
          // allocating ports without seeing slot port blocks.
          if (withSlots && version !== FORMAT_WITH_SLOTS) db.exec(SLOT_SCHEMA)
          if (withSlots) assert(hasSlotTables(db), 'A slot connection opens a format-4 store')
        }).immediate()
      } else if (withSlots) {
        assert(hasSlotTables(db), 'A slot connection opens a format-4 store')
      }
    }
    return db
  } catch (cause) {
    connection?.close()
    throw new SiloError(
      `LEASE_STORE_UNAVAILABLE: cannot open ${storePath}; allocation refused`,
      'LEASE_STORE_UNAVAILABLE',
      { cause },
    )
  }
}

/** Null when there is no store yet, also while another process is creating it. */
export const openStoreIfCreated = (storePath: string, readonly: boolean): Database | null => {
  if (fileMissing(storePath)) return null
  try {
    return openDatabase(storePath, readonly, false)
  } catch (error) {
    if (error instanceof SiloError && error.cause instanceof StoreNotCreatedError) return null
    throw error
  }
}

const OUTPUT_WAY_OUT =
  "In silo.toml, set output to a file in another folder of this project: a new one, or one kept for silo output. Another instance name does not help. The claim stays even if that project's folder was deleted."

const unallocatedAndUnlocked = (row: ProjectRow): boolean =>
  row.generation === 0 && row.operation_token === null

const lookupProject = (db: Database, root: RootIdentity): ProjectRow | null => {
  const row = db
    .query<ProjectRow, [string]>('SELECT * FROM projects WHERE retired = 0 AND digest = ?')
    .get(root.hash)
  if (!row) return null
  assert.equal(row.root, root.canonical, 'Two project paths have the same digest')
  // Older versions left rows at generation zero after successful cleanup.
  if (
    unallocatedAndUnlocked(row) &&
    db.query('SELECT 1 FROM allocations WHERE project_id = ? LIMIT 1').get(row.id)
  )
    return null
  return row
}

const assertRootMissing = ({ id, root }: ProjectRow): void => {
  if (!fileMissing(root)) {
    throw new SiloError(
      `Project ${id} still has a root at ${root}. Run silo down --clean from that project.`,
      'PROJECT_ROOT_EXISTS',
    )
  }
}

/** A command that died leaves its operation behind; the next command takes it over. */
const operationAvailable = (row: ProjectRow): boolean =>
  row.operation_token === null || (row.operation_pid !== null && processAbsent(row.operation_pid))

const takeOperation = (db: Database, projectId: string, token: string): void => {
  db.query(
    'UPDATE projects SET operation_token = ?, operation_pid = ?, operation_started = ? WHERE id = ?',
  ).run(token, process.pid, new Date().toISOString(), projectId)
}

/** Deletes the record and everything it reserved; called in a write transaction. */
const discardProject = (db: Database, projectId: string): void => {
  for (const table of [
    'claims',
    'completions',
    'launches',
    'files',
    'resources',
    'sinks',
    'allocations',
  ]) {
    db.query(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId)
  }
  db.query('DELETE FROM projects WHERE id = ?').run(projectId)
}

const storedByRelease14 = (row: ProjectRow): boolean =>
  row.physical_root !== pathIdentity(row.digest)

const readLaunches = (db: Database, project: ProjectRow): Launch[] => {
  const read = storedByRelease14(project)
    ? launchOfRelease14
    : (stored: unknown) => LaunchSchema.parse(stored)
  return db
    .query<JsonRow, [string, number]>(
      'SELECT receipt FROM launches WHERE project_id = ? AND generation = ? ORDER BY rowid',
    )
    .all(project.id, project.generation)
    .map((row) => read(JSON.parse(row.receipt)))
}

type AllocationRecord = { allocation: Allocation; problem: string | null }

const readAllocation = (db: Database, project: ProjectRow): AllocationRecord | null => {
  if (project.generation === 0) return null
  const key: [string, number] = [project.id, project.generation]
  const row = db
    .query<AllocationRow & { phase: string }, typeof key>(
      'SELECT snapshot, phase, problem FROM allocations WHERE project_id = ? AND generation = ?',
    )
    .get(...key)
  if (!row)
    throw new SiloError(
      'Committed allocation is missing; refusing recovery',
      'LEASE_STORE_UNAVAILABLE',
    )
  const snapshot: unknown = JSON.parse(row.snapshot)
  if (!storedByRelease14(project))
    return { allocation: AllocationSchema.parse(snapshot), problem: row.problem }
  const launches = db
    .query<JsonRow, typeof key>(
      'SELECT receipt FROM launches WHERE project_id = ? AND generation = ?',
    )
    .all(...key)
    .map((launch): unknown => JSON.parse(launch.receipt))
  const liveResources =
    db
      .query(
        'SELECT 1 FROM resources WHERE project_id = ? AND generation = ? AND deleted = 0 LIMIT 1',
      )
      .get(...key) !== null
  const abandoned = project.operation_token !== null && operationAvailable(project)
  return {
    allocation: allocationOfRelease14(snapshot, {
      phase: row.phase,
      launches,
      liveResources,
      abandoned,
    }),
    problem: row.problem,
  }
}

/** A folder nobody may look at is not known to be gone. */
const rootIsGone = (root: string): boolean => {
  try {
    return fileMissing(root)
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'EACCES' || error.code === 'EPERM')
    )
      return false
    throw error
  }
}

/** Converts a project stored by silo 1.4, which refuses it from then on. */
const adoptProject = (db: Database, row: ProjectRow): ProjectRow => {
  if (!storedByRelease14(row)) return row
  const adopted = { ...row, physical_root: pathIdentity(row.digest) }
  const current = readAllocation(db, row)
  const launches = readLaunches(db, row)
  // Nothing reads an earlier generation, whose cleanup preceded this one.
  for (const table of ['completions', 'launches', 'files', 'resources', 'sinks', 'allocations']) {
    db.query(`DELETE FROM ${table} WHERE project_id = ? AND generation != ?`).run(
      row.id,
      row.generation,
    )
  }
  db.query("DELETE FROM claims WHERE project_id = ? AND domain = 'file-target'").run(row.id)
  for (const table of ['resources', 'sinks'])
    db.query(`DELETE FROM ${table} WHERE project_id = ?`).run(row.id)
  for (const file of db
    .query<{ role: string; receipt: string }, [string]>(
      'SELECT role, receipt FROM files WHERE project_id = ?',
    )
    .all(row.id)) {
    const { receipt, temporary } = fileOfRelease14(JSON.parse(file.receipt))
    if (temporary) rmSync(temporary, { force: true })
    db.query('UPDATE files SET receipt = ? WHERE project_id = ? AND role = ?').run(
      JSON.stringify(receipt),
      row.id,
      file.role,
    )
  }
  for (const launch of launches)
    db.query('UPDATE launches SET receipt = ? WHERE project_id = ? AND id = ?').run(
      JSON.stringify(launch),
      row.id,
      launch.id,
    )
  if (current)
    db.query('UPDATE allocations SET snapshot = ? WHERE project_id = ?').run(
      JSON.stringify(current.allocation),
      row.id,
    )
  db.query('UPDATE projects SET physical_root = ? WHERE id = ?').run(adopted.physical_root, row.id)
  return adopted
}

/** Compares the process with the recorded one, because its number alone may name another program by now. */
const launchState = (launch: Launch, completion: ExecutorCompletion | null): LaunchState => {
  // Nobody granted a planned command, so it never ran.
  if (launch.phase !== 'running') return 'ended'
  const { supervisor, group } = observeProcesses(launch)
  if (supervisor === 'ours' || group === 'ours') return 'live'
  if (supervisor === 'unknown' || group === 'unknown') return 'unknown'
  return completion ? 'ended' : 'unrecorded-end'
}

export type ProjectInspection = {
  schemaVersion: 1
  projectId: string
  root: string
  generation: number
  phase: LifecyclePhase | 'unallocated'
  problem: string | null
  operation: { token: string; pid: number | null; startedAt: string | null } | null
  allocation: Allocation | null
  claims: Claim[]
  launches: Launch[]
  files: FileReceipt[]
  /** Always empty: silo 1.4 kept records here that nothing needs. */
  resources: []
  sinks: []
  completions: ExecutorCompletion[]
}

type OperationOptions = {
  storePath?: string
  legacyInputs?: Parameters<typeof findLegacyState>[1]
  executorEntrypoint?: string
}

/** The sole mutation capability: every effect is fenced by this root, generation and operation. */
export class ProjectOperation {
  private closed = false
  private sealedInterruptionRow: AllocationRow | null = null

  private constructor(
    private readonly db: Database,
    readonly storePath: string,
    private project: ProjectRow,
    readonly token: string,
    readonly executorEntrypoint: string,
    readonly completionJournal: 'account' | 'parent',
    private readonly protectedDirectories: readonly string[],
  ) {
    const connections = operationConnections.get(storePath) ?? new Set<Database>()
    connections.add(db)
    operationConnections.set(storePath, connections)
    OperationInterrupts.current()?.recordWith({
      storePath,
      projectId: this.projectId,
      generation: () => this.generation,
      revision: () => JSON.stringify(this.interruptionRow()),
      record: (error) => this.recordInterruption(error),
    })
  }

  /** Of the work that asks, because a cleanup must go on after the interrupt that ended a start. */
  get signal(): AbortSignal | undefined {
    return OperationInterrupts.current()?.signal
  }

  private interruptionRow(): AllocationRow | null {
    if (this.closed) return this.sealedInterruptionRow
    return this.db
      .query<AllocationRow, [string, number]>(
        'SELECT snapshot, problem FROM allocations WHERE project_id = ? AND generation = ?',
      )
      .get(this.projectId, this.generation)
  }

  private recordInterruption(error: unknown): void {
    // The foreground Tilt wait releases its operation capability so down can
    // acquire it. Record the signal even in that gap, but never write through
    // another operation's fence or into a changed allocation. The closed
    // capability's last revision also fences a later restart in this generation.
    const row = this.interruptionRow()
    if (!row) return
    const db = this.closed ? openDatabase(this.storePath, false, false) : this.db
    try {
      withStoreBusy(this.storePath, () =>
        db
          .transaction(() => {
            db.query(
              `UPDATE allocations SET problem = ?
          WHERE project_id = ? AND generation = ? AND EXISTS (
            SELECT 1 FROM projects WHERE id = ? AND generation = ?
              AND (operation_token = ? OR (operation_token IS NULL
                AND snapshot = ? AND problem IS ?)))`,
            ).run(
              problemText(error),
              this.projectId,
              this.generation,
              this.projectId,
              this.generation,
              this.token,
              row.snapshot,
              row.problem,
            )
          })
          .immediate(),
      )
    } finally {
      if (this.closed) db.close()
    }
  }

  static async open(root: string, options: OperationOptions = {}): Promise<ProjectOperation> {
    const owner = await ProjectOperation.acquire(root, options, false)
    assert(owner !== null, 'A creating acquisition must return an operation')
    return owner
  }

  static openExisting(
    root: string,
    options: OperationOptions = {},
  ): Promise<ProjectOperation | null> {
    return ProjectOperation.acquire(root, options, true)
  }

  private static async acquire(
    root: string,
    options: OperationOptions,
    existingOnly: boolean,
  ): Promise<ProjectOperation | null> {
    await assertNoLegacyState(root, options.legacyInputs)
    OperationInterrupts.current()?.throwIfAborted()
    const identity = rootIdentity(root)
    const storePath = options.storePath ?? accountStorePath()
    const db = existingOnly ? openStoreIfCreated(storePath, false) : openDatabase(storePath, false)
    if (!db) return null
    const token = randomUUID()
    try {
      const project = db
        .transaction((): ProjectRow | null => {
          let row = lookupProject(db, identity)
          if (!row && existingOnly) return null
          if (!row) {
            const idle = db
              .query<{ id: string }, [string]>(
                'SELECT id FROM projects WHERE retired = 0 AND digest = ?',
              )
              .get(identity.hash)
            if (idle) discardProject(db, idle.id)
            const count = db
              .query<{ count: number }, []>('SELECT count(*) AS count FROM projects')
              .get()!.count
            if (count >= MAX_PROJECTS)
              throw new SiloError('Lease store project limit reached', 'STORE_FULL')
            db.query(
              'INSERT INTO projects (id, root, digest, physical_root) VALUES (?, ?, ?, ?)',
            ).run(randomUUID(), identity.canonical, identity.hash, pathIdentity(identity.hash))
            row = lookupProject(db, identity)!
          }
          if (!operationAvailable(row)) {
            throw new SiloError(
              `BUSY: another silo command (process ${row.operation_pid}) is working on ${row.root}. Wait until it ends, then retry.`,
              'BUSY',
            )
          }
          row = adoptProject(db, row)
          takeOperation(db, row.id, token)
          return { ...row, operation_token: token, operation_pid: process.pid }
        })
        .immediate()
      if (!project) {
        db.close()
        return null
      }
      return new ProjectOperation(
        db,
        storePath,
        project,
        token,
        options.executorEntrypoint ?? new URL('../cli.ts', import.meta.url).pathname,
        options.storePath === undefined ? 'account' : 'parent',
        legacyRegistryDirectories(options.legacyInputs),
      )
    } catch (error) {
      db.close()
      return withStoreBusy(storePath, () => {
        throw error
      })
    }
  }

  /** Lists allocated records by stored identity, even when their roots cannot be opened. */
  static listAllocated(storePath = accountStorePath()): AllocatedProjectReference[] {
    const db = openStoreIfCreated(storePath, true)
    if (!db) return []
    try {
      return withStoreBusy(storePath, () =>
        db
          .query<AllocatedProjectReference, []>(
            'SELECT id AS projectId, root, generation FROM projects WHERE retired = 0 AND generation > 0 ORDER BY root, id',
          )
          .all(),
      )
    } finally {
      db.close()
    }
  }

  /** Opens a project whose folder is gone, to clean it up. */
  static openMissing(projectId: string, storePath = accountStorePath()): ProjectOperation {
    const notFound = () =>
      new SiloError(`No allocated project lease for ID ${projectId}.`, 'LEASE_NOT_FOUND')
    const db = openStoreIfCreated(storePath, false)
    if (!db) throw notFound()
    const token = randomUUID()
    try {
      const project = withStoreBusy(storePath, () =>
        db
          .transaction(() => {
            const row = db
              .query<ProjectRow, [string]>(
                'SELECT * FROM projects WHERE id = ? AND retired = 0 AND generation > 0',
              )
              .get(projectId)
            if (!row) throw notFound()
            assertRootMissing(row)
            if (!operationAvailable(row)) {
              throw new SiloError(
                `BUSY: project ${row.id} at ${row.root} has an operation (pid ${row.operation_pid}). Wait for its owner to exit, then retry.`,
                'BUSY',
              )
            }
            const adopted = adoptProject(db, row)
            takeOperation(db, row.id, token)
            return { ...adopted, operation_token: token, operation_pid: process.pid }
          })
          .immediate(),
      )
      return new ProjectOperation(db, storePath, project, token, import.meta.path, 'parent', [])
    } catch (error) {
      db.close()
      throw error
    }
  }

  /** Deletes records that reserve nothing: those that silo 1.4 retired, and those never allocated whose folder is gone. */
  static pruneIdle(storePath = accountStorePath()): ProjectReference[] {
    const db = openStoreIfCreated(storePath, false)
    if (!db) return []
    try {
      return withStoreBusy(storePath, () =>
        db
          .transaction(() => {
            const idle = db
              .query<ProjectRow & { retired: number }, []>(
                'SELECT * FROM projects WHERE retired = 1 OR generation = 0 ORDER BY root, id',
              )
              .all()
              .filter(
                (row) => operationAvailable(row) && (row.retired === 1 || rootIsGone(row.root)),
              )
            for (const { id } of idle) discardProject(db, id)
            return idle.map(({ id, root }) => ({ projectId: id, root }))
          })
          .immediate(),
      )
    } finally {
      db.close()
    }
  }

  static inspect(root: string, storePath = accountStorePath()): ProjectInspection | null {
    const db = openStoreIfCreated(storePath, true)
    if (!db) return null
    try {
      return withStoreBusy(storePath, () =>
        db.transaction((): ProjectInspection | null => {
          const project = lookupProject(db, rootIdentity(root))
          if (!project) return null
          const record = readAllocation(db, project)
          const params: [string, number] = [project.id, project.generation]
          const records = (table: 'files' | 'completions'): JsonRow[] =>
            db
              .query<JsonRow, typeof params>(
                `SELECT receipt FROM ${table} WHERE project_id = ? AND generation = ?`,
              )
              .all(...params)
          const launches = readLaunches(db, project)
          const completions = records('completions').map((r) =>
            ExecutorCompletionSchema.parse(JSON.parse(r.receipt)),
          )
          return {
            schemaVersion: 1 as const,
            projectId: project.id,
            root: project.root,
            generation: project.generation,
            phase: record
              ? lifecyclePhase({
                  lifecycle: record.allocation.lifecycle,
                  launches: launches.map((launch) =>
                    launchState(launch, completions.find((c) => c.launchId === launch.id) ?? null),
                  ),
                })
              : 'unallocated',
            problem: record?.problem ?? null,
            operation: project.operation_token
              ? {
                  token: project.operation_token,
                  pid: project.operation_pid,
                  startedAt: project.operation_started,
                }
              : null,
            allocation: record?.allocation ?? null,
            claims: db
              .query<Claim, typeof params>(
                'SELECT domain, resource, is_prefix AS prefix FROM claims WHERE project_id = ? AND generation = ? ORDER BY domain, resource',
              )
              .all(...params)
              .map((c) => ({
                domain: c.domain,
                resource: c.resource,
                ...(c.prefix ? { prefix: true } : {}),
              })),
            launches,
            files: records('files').map((r) => FileReceiptSchema.parse(JSON.parse(r.receipt))),
            resources: [],
            sinks: [],
            completions,
          }
        })(),
      )
    } finally {
      db.close()
    }
  }

  get projectId(): string {
    return this.project.id
  }
  get root(): string {
    return this.project.root
  }
  get generation(): number {
    return this.project.generation
  }

  private static executorGrant(db: Database, context: ExecutorContext): RunningLaunch {
    if (context.leaderPid !== process.pid || context.groupId !== process.pid)
      throw new SiloError('Executor does not own the recorded group leader', 'STALE_EXECUTOR')
    const project = lookupProject(db, rootIdentity(context.root))
    if (project?.id !== context.projectId || project.generation !== context.generation)
      throw new SiloError('Executor generation no longer exists', 'STALE_EXECUTOR')
    const row = db
      .query<JsonRow, [string, number, string]>(
        'SELECT receipt FROM launches WHERE project_id = ? AND generation = ? AND id = ?',
      )
      .get(context.projectId, context.generation, context.launchId)
    const launch = row ? LaunchSchema.parse(JSON.parse(row.receipt)) : null
    if (
      launch?.phase !== 'running' ||
      launch.leaderPid !== process.pid ||
      launch.groupId !== context.groupId
    )
      throw new SiloError('Executor grant does not match this process', 'STALE_EXECUTOR')
    return launch
  }

  static async validateExecutorGrant(
    context: ExecutorContext,
    grant: RunningLaunch,
  ): Promise<void> {
    await assertNoLegacyState(context.root)
    const storePath = accountStorePath()
    const db = openDatabase(storePath, true)
    try {
      withStoreBusy(storePath, () =>
        assert.deepEqual(
          this.executorGrant(db, context),
          grant,
          'Executor grant differs from its durable receipt',
        ),
      )
    } finally {
      db.close()
    }
  }

  /** Refusal is journaled only if the parent durably granted this exact executor. */
  static async recordExecutorRefusal(context: ExecutorContext): Promise<void> {
    const launch = this.inspect(context.root)?.launches.find(
      (launch) => launch.id === context.launchId,
    )
    if (
      launch?.phase !== 'running' ||
      launch.leaderPid !== context.leaderPid ||
      launch.groupId !== context.groupId
    )
      return
    await this.recordExecutorCompletion(context, {
      started: false,
      exitCode: 77,
      completedAt: new Date().toISOString(),
    })
  }

  /** An executor may append its own immutable fact; it cannot change lifecycle or claims. */
  static async recordExecutorCompletion(
    context: ExecutorContext,
    result: Pick<ExecutorCompletion, 'started' | 'exitCode' | 'completedAt'>,
  ): Promise<void> {
    await assertNoLegacyState(context.root)
    const storePath = accountStorePath()
    const db = openDatabase(storePath, false, false)
    const completion = ExecutorCompletionSchema.parse({
      ...context,
      ...result,
      launchId: context.launchId,
    })
    try {
      withStoreBusy(storePath, () =>
        db
          .transaction(() => {
            this.executorGrant(db, context)
            const old = db
              .query<JsonRow, [string, number, string]>(
                'SELECT receipt FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?',
              )
              .get(context.projectId, context.generation, context.launchId)
            if (old) {
              const recorded = ExecutorCompletionSchema.parse(JSON.parse(old.receipt))
              assert.deepEqual(
                [recorded.started, recorded.exitCode, recorded.leaderPid, recorded.groupId],
                [completion.started, completion.exitCode, completion.leaderPid, completion.groupId],
                'Executor completion is immutable',
              )
              return
            }
            db.query(
              'INSERT INTO completions (project_id, generation, launch_id, receipt) VALUES (?, ?, ?, ?)',
            ).run(
              context.projectId,
              context.generation,
              context.launchId,
              JSON.stringify(completion),
            )
          })
          .immediate(),
      )
    } finally {
      db.close()
    }
  }

  /**
   * Observes an immutable completion without waiting on a lock or requiring
   * an operation. Uses only a sole connection; multiple operations yield no
   * fact. A locked read throws, and the caller may try a later poll.
   */
  static readExecutorCompletion(key: CompletionKey): ExecutorCompletion | null {
    const connections = operationConnections.get(key.storePath)
    if (connections && connections.size > 1) return null
    const existing = connections?.values().next().value
    if (existing) {
      try {
        existing.exec('PRAGMA busy_timeout = 0;')
        return selectCompletion(existing, key)
      } finally {
        existing.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`)
      }
    }
    const db = openDatabase(key.storePath, true, false, 0)
    try {
      return selectCompletion(db, key)
    } finally {
      db.close()
    }
  }

  /** The executor's immutable fact for one of this generation's launches, once it is durable. */
  private executorCompletion(launchId: string): ExecutorCompletion | null {
    return selectCompletion(this.db, {
      projectId: this.projectId,
      generation: this.generation,
      launchId,
    })
  }

  /** Records each command that has ended since the last look, also when nobody recorded how. */
  settleLaunches(): void {
    for (const launch of this.launches()) {
      if (launch.phase === 'planned') {
        this.storeLaunch({ ...launch, phase: 'ended', exitCode: null })
        continue
      }
      if (launch.phase !== 'running') continue
      const completion = this.executorCompletion(launch.id)
      const state = launchState(launch, completion)
      if (state === 'ended' || state === 'unrecorded-end')
        this.endLaunch(launch, completion?.exitCode ?? null)
    }
  }

  /** Records a command whose supervisor exited, and returns the exit code to go by: the executor's own, when it left one. */
  async recordEnd(launchId: string, supervisorExitCode: number): Promise<number> {
    const launch = this.launches().find(({ id }) => id === launchId)
    if (launch?.phase !== 'running')
      throw new SiloError(`Launch ${launchId} is not running in this operation`, 'STALE_OPERATION')
    const gone = await waitUntil(
      () => ['ended', 'unrecorded-end'].includes(launchState(launch, null)),
      KILL_SETTLE_MS,
    )
    if (!gone)
      throw new SiloError(
        `CLEANUP_REQUIRED: ${launch.kind} lost its supervisor, and processes it started may still run. Run silo down.`,
        'CLEANUP_REQUIRED',
      )
    const exitCode = this.executorCompletion(launchId)?.exitCode ?? supervisorExitCode
    this.endLaunch(launch, exitCode)
    return exitCode
  }

  private endLaunch({ id, kind, command }: RunningLaunch, exitCode: number | null): void {
    this.storeLaunch({ id, kind, command, phase: 'ended', exitCode })
  }

  assertCurrent(): void {
    if (this.closed) throw new SiloError('Operation has closed', 'STALE_OPERATION')
    const row = this.db
      .query<{ generation: number; operation_token: string | null }, [string]>(
        'SELECT generation, operation_token FROM projects WHERE id = ?',
      )
      .get(this.projectId)
    if (row?.operation_token !== this.token || row.generation !== this.generation) {
      throw new SiloError(
        'STALE_OPERATION: project generation or operation changed',
        'STALE_OPERATION',
      )
    }
  }

  current(): AllocationRecord | null {
    this.assertCurrent()
    return readAllocation(this.db, this.project)
  }

  /** Works out the state afresh; it looks at the recorded processes, so ask once and keep the answer. */
  phase(): LifecyclePhase {
    return lifecyclePhase({
      lifecycle: this.current()!.allocation.lifecycle,
      launches: this.launches().map((launch) =>
        launchState(launch, this.executorCompletion(launch.id)),
      ),
    })
  }

  private transaction<T>(run: () => T): T {
    this.assertCurrent()
    return withStoreBusy(this.storePath, () =>
      this.db
        .transaction(() => {
          this.assertCurrent()
          return run()
        })
        .immediate(),
    )
  }

  excludedPorts(): Set<number> {
    this.assertCurrent()
    const claimed = this.db
      .query<{ resource: string }, [string, number]>(
        "SELECT resource FROM claims WHERE domain = 'host-port' AND NOT (project_id = ? AND generation = ?)",
      )
      .all(this.projectId, this.generation)
      .map((r) => Number(r.resource))
    const slotted = hasSlotTables(this.db)
      ? this.db
          .query<{ port: number }, []>('SELECT port FROM slot_ports')
          .all()
          .map((r) => r.port)
      : []
    return new Set([...claimed, ...slotted])
  }

  private assertUnclaimedByOthers(claim: Claim): void {
    const conflict = this.db
      .query<
        { resource: string; root: string },
        [string, string, string, string, number, string, string]
      >(
        `SELECT resource, root FROM claims JOIN projects ON projects.id = claims.project_id
       WHERE project_id != ? AND domain = ? AND (resource = ? OR (is_prefix = 1 AND substr(?, 1, length(resource)) = resource)
       OR (? = 1 AND substr(resource, 1, length(?)) = ?)) LIMIT 1`,
      )
      .get(
        this.projectId,
        claim.domain,
        claim.resource,
        claim.resource,
        claim.prefix ? 1 : 0,
        claim.resource,
        claim.resource,
      )
    // Host ports are one domain across generation claims and slot port blocks.
    const slotHolder =
      claim.domain === 'host-port' && hasSlotTables(this.db)
        ? this.db
            .query<{ root: string }, [number]>(
              "SELECT json_extract(slot_runs.receipt, '$.root') AS root FROM slot_ports JOIN slot_runs ON slot_runs.id = slot_ports.run_id WHERE port = ?",
            )
            .get(Number(claim.resource))
        : null
    if (conflict || slotHolder) {
      const owner = conflict?.root ?? `a slot run in ${slotHolder!.root}`
      const code = claim.domain === 'host-port' ? 'PORT_CLAIM_CONFLICT' : 'NAME_CONFLICT'
      throw new SiloError(
        `${code}: ${claim.domain}/${claim.resource} belongs to ${owner}; choose another name.`,
        code,
        { details: { owner, resource: claim } },
      )
    }
  }

  private insertClaim(claim: Claim, generation: number): void {
    this.assertUnclaimedByOthers(claim)
    this.db
      .query(
        'INSERT INTO claims (domain, resource, project_id, generation, is_prefix) VALUES (?, ?, ?, ?, ?)',
      )
      .run(claim.domain, claim.resource, this.projectId, generation, claim.prefix ? 1 : 0)
  }

  /** Commits the complete snapshot and all claims, or leaves the prior generation intact. */
  allocate(
    allocation: Allocation,
    claims: Claim[],
    targets: { role: FileRole; target: FileTarget }[],
  ): void {
    if (claims.length + targets.length > MAX_CLAIMS)
      throw new SiloError('Allocation exceeds claim limit', 'INVALID_CONFIG')
    const previous = this.current()
    assert(
      !previous?.allocation.lifecycle.start,
      'Only a project without anything started may be allocated again',
    )
    const generation = this.db
      .query<{ next: number }, [string]>(
        'SELECT coalesce(max(generation), 0) + 1 AS next FROM allocations WHERE project_id = ?',
      )
      .get(this.projectId)!.next
    if (!Number.isSafeInteger(generation))
      throw new SiloError('Allocation generation limit reached', 'STORE_FULL')
    // A taken name comes before the files that are named after it, so that the caller can try another name.
    for (const claim of claims) this.assertUnclaimedByOthers(claim)
    const receipts = targets.map(({ role, target }): FileReceipt => {
      const unmarkedHashes = this.fileReceipt(role)?.unmarkedHashes
      return { role, target, ...(unmarkedHashes ? { unmarkedHashes } : {}) }
    })
    for (const receipt of receipts) {
      if (
        receipts.some((other) => other !== receipt && isSameTarget(other.target, receipt.target))
      ) {
        throw new SiloError(
          `PATH_CONFLICT: two generated files, or one and the config, share the path ${receipt.target.path}`,
          'PATH_CONFLICT',
        )
      }
      this.assertUnusedByOthers(receipt.target)
      if (receipt.role !== 'config' && readOccupant(receipt).kind === 'foreign')
        throw foreignFile(receipt.target.path)
    }
    for (const old of this.files()) {
      if (
        old.role === 'config' ||
        receipts.some((next) => next.role === old.role && next.target.path === old.target.path)
      )
        continue
      if (readOccupant(old).kind === 'generated') {
        throw new SiloError(
          `PATH_CONFLICT: this config no longer uses ${old.target.path}. Run silo down --clean, then retry.`,
          'PATH_CONFLICT',
        )
      }
    }
    this.transaction(() => {
      if (previous) this.releaseClaims()
      this.db
        .query(
          "INSERT INTO allocations (project_id, generation, snapshot, phase) VALUES (?, ?, ?, 'reserved')",
        )
        .run(this.projectId, generation, JSON.stringify(AllocationSchema.parse(allocation)))
      for (const claim of claims) this.insertClaim(claim, generation)
      for (const receipt of receipts) {
        this.assertUnusedByOthers(receipt.target)
        this.db
          .query('INSERT INTO files (project_id, generation, role, receipt) VALUES (?, ?, ?, ?)')
          .run(this.projectId, generation, receipt.role, JSON.stringify(receipt))
      }
      this.db
        .query(
          'UPDATE projects SET generation = ? WHERE id = ? AND operation_token = ? AND generation = ?',
        )
        .run(generation, this.projectId, this.token, this.generation)
    })
    this.project = { ...this.project, generation }
  }

  private files(): FileReceipt[] {
    this.assertCurrent()
    return this.db
      .query<JsonRow, [string, number]>(
        'SELECT receipt FROM files WHERE project_id = ? AND generation = ?',
      )
      .all(this.projectId, this.generation)
      .map((r) => FileReceiptSchema.parse(JSON.parse(r.receipt)))
  }

  private fileReceipt(role: FileRole): FileReceipt | undefined {
    return this.files().find((receipt) => receipt.role === role)
  }

  prepareTarget(base: string, relative: string, role: FileRole): FileTarget {
    this.assertCurrent()
    return prepareFileTarget(base, relative, role, this.protectedDirectories)
  }

  /** The root of another project that writes this file. Silo 1.4 claims files in another form, so the recorded paths decide. */
  otherProjectWriting(target: FileTarget): string | null {
    const peers = this.db
      .query<{ root: string; receipt: string }, [string, string]>(
        `SELECT projects.root, files.receipt FROM files JOIN projects ON projects.id = files.project_id AND projects.generation = files.generation
       WHERE projects.retired = 0 AND projects.id != ? AND json_extract(files.receipt, '$.target.parent') = ?`,
      )
      .all(this.projectId, target.parent)
    return (
      peers.find((peer) =>
        isSameTarget(FileReceiptSchema.parse(JSON.parse(peer.receipt)).target, target),
      )?.root ?? null
    )
  }

  private assertUnusedByOthers(target: FileTarget): void {
    const owner = this.otherProjectWriting(target)
    if (owner !== null)
      throw new SiloError(
        `PATH_CONFLICT: ${target.path} belongs to ${owner}. ${OUTPUT_WAY_OUT}`,
        'PATH_CONFLICT',
        { details: { owner, path: target.path } },
      )
  }

  assertFileWritable(target: FileTarget): void {
    this.assertCurrent()
    this.assertUnusedByOthers(target)
  }

  file(role: Exclude<FileRole, 'config'>): GeneratedFile {
    const receipt = this.fileReceipt(role)
    if (!receipt) throw new SiloError(`This allocation has no ${role} file`, 'PATH_CONFLICT')
    return new GeneratedFile(this, receipt)
  }

  /** Deletes the generated files and returns the paths where it left a file of somebody else. */
  removeFiles(): string[] {
    return this.files()
      .filter((receipt) => receipt.role !== 'config')
      .filter((receipt) => new GeneratedFile(this, receipt).remove().leftForeign)
      .map((receipt) => receipt.target.path)
  }

  launches(): Launch[] {
    this.assertCurrent()
    return readLaunches(this.db, this.project)
  }

  resourceClaims(): Claim[] {
    this.assertCurrent()
    return this.db
      .query<Claim, [string, number]>(
        'SELECT domain, resource, is_prefix AS prefix FROM claims WHERE project_id = ? AND generation = ?',
      )
      .all(this.projectId, this.generation)
      .map((c) => ({
        domain: c.domain,
        resource: c.resource,
        ...(c.prefix ? { prefix: true } : {}),
      }))
  }

  /** Records a command before it can run. From here on, the project may own something in Docker. */
  planLaunch({
    kind,
    command,
  }: Pick<Launch, 'kind' | 'command'>): Extract<Launch, { phase: 'planned' }> {
    const launch = { id: randomUUID(), kind, command, phase: 'planned' as const }
    this.transaction(() => {
      if (this.launches().length >= MAX_LAUNCHES) {
        for (const { id } of this.launches().filter(({ phase }) => phase === 'ended')) {
          this.db
            .query(
              'DELETE FROM completions WHERE project_id = ? AND generation = ? AND launch_id = ?',
            )
            .run(this.projectId, this.generation, id)
          this.db
            .query('DELETE FROM launches WHERE project_id = ? AND generation = ? AND id = ?')
            .run(this.projectId, this.generation, id)
        }
      }
      if (this.launches().length >= MAX_LAUNCHES)
        throw new SiloError(
          `More than ${MAX_LAUNCHES} commands of this project have not ended. Run silo down.`,
          'STORE_FULL',
        )
      this.db
        .query('INSERT INTO launches (project_id, generation, id, receipt) VALUES (?, ?, ?, ?)')
        .run(this.projectId, this.generation, launch.id, JSON.stringify(LaunchSchema.parse(launch)))
    })
    return launch
  }

  recordRunning(launch: RunningLaunch): void {
    this.storeLaunch(launch)
  }

  private storeLaunch(launch: Launch): void {
    this.transaction(() => {
      const old = this.launches().find(({ id }) => id === launch.id)
      const next = {
        planned: ['running', 'ended'],
        running: ['ended'],
        ended: [],
      } as const satisfies Record<Launch['phase'], readonly Launch['phase'][]>
      assert(
        old && next[old.phase].some((phase) => phase === launch.phase),
        `Launch ${launch.id} cannot become ${launch.phase}`,
      )
      this.db
        .query('UPDATE launches SET receipt = ? WHERE project_id = ? AND generation = ? AND id = ?')
        .run(JSON.stringify(LaunchSchema.parse(launch)), this.projectId, this.generation, launch.id)
    })
  }

  private change(edit: (allocation: Allocation) => Allocation, problem: string | null): void {
    this.transaction(() => {
      const record = readAllocation(this.db, this.project)
      assert(record, 'Only an allocated project has a state')
      this.db
        .query(
          'UPDATE allocations SET snapshot = ?, problem = ? WHERE project_id = ? AND generation = ?',
        )
        .run(
          JSON.stringify(AllocationSchema.parse(edit(record.allocation))),
          problem,
          this.projectId,
          this.generation,
        )
    })
  }

  private recordLifecycle(edit: (lifecycle: Lifecycle) => Lifecycle, problem: string | null): void {
    this.change((allocation) => ({ ...allocation, lifecycle: edit(allocation.lifecycle) }), problem)
  }

  /** From here until the start's end is recorded, a crash leaves a project that needs cleanup. */
  beginStart(): void {
    this.recordLifecycle(
      ({ start }) => ({
        start: { at: start?.at ?? new Date().toISOString(), ended: false },
        cleanup: null,
      }),
      null,
    )
  }

  /** A failed start has ended too; `problem` keeps why for status. */
  endStart(problem: string | null = null): void {
    this.recordLifecycle(
      ({ start, cleanup }) => ({ start: start && { ...start, ended: true }, cleanup }),
      problem,
    )
  }

  beginCleanup(k3d: boolean): void {
    this.recordLifecycle(
      ({ start }) => ({ start, cleanup: { at: new Date().toISOString(), ended: false, k3d } }),
      null,
    )
  }

  /** `k3d` tells whether nothing of the cluster is left; then the project owns nothing in Docker any more. */
  endCleanup(k3d: boolean): void {
    this.change(
      ({ state: { tiltPid: _pid, tiltStartedAt: _at, ...state }, lifecycle, ...allocation }) => ({
        ...allocation,
        state: { ...state, k3dClusterCreated: state.k3dClusterCreated && !k3d },
        lifecycle: {
          start: k3d ? null : lifecycle.start && { ...lifecycle.start, ended: true },
          cleanup: { at: new Date().toISOString(), ended: true, k3d },
        },
      }),
      null,
    )
  }

  /** `k3d cluster create` ran to its end. Whether the cluster still exists is Docker's to say. */
  recordClusterCreated(): void {
    this.change(
      (allocation) => ({ ...allocation, state: { ...allocation.state, k3dClusterCreated: true } }),
      null,
    )
  }

  /** Only for a project that owns nothing in Docker, so nothing is left behind in the earlier engine. */
  recordEngine(engine: Engine): void {
    this.change((allocation) => {
      assert(
        allocation.lifecycle.start === null,
        'A project that started something keeps its engine',
      )
      return { ...allocation, engine }
    }, null)
  }

  recordTilt(supervisorPid: number | null): void {
    this.change(
      ({ state: { tiltPid: _pid, tiltStartedAt: _at, ...state }, ...allocation }) => ({
        ...allocation,
        state: {
          ...state,
          ...(supervisorPid === null
            ? {}
            : { tiltPid: supervisorPid, tiltStartedAt: new Date().toISOString() }),
        },
      }),
      null,
    )
  }

  noteProblem(error: unknown): void {
    if (this.signal?.aborted) return // The command scope records interruption across acquisition gaps.
    this.change((allocation) => allocation, problemText(error))
  }

  /** Deletes this project's record and frees its ports and names. */
  retire(): void {
    this.transaction(() => discardProject(this.db, this.projectId))
    this.close()
  }

  private releaseClaims(): void {
    this.db
      .query('DELETE FROM claims WHERE project_id = ? AND generation = ?')
      .run(this.projectId, this.generation)
  }

  finish(): void {
    if (this.closed) return
    try {
      this.transaction(() => {
        this.sealedInterruptionRow = this.interruptionRow()
        this.db
          .query(
            'UPDATE projects SET operation_token = NULL, operation_pid = NULL, operation_started = NULL WHERE id = ? AND generation = ? AND operation_token = ?',
          )
          .run(this.projectId, this.generation, this.token)
      })
    } finally {
      this.close()
    }
  }

  private close(): void {
    this.closed = true
    const connections = operationConnections.get(this.storePath)
    connections?.delete(this.db)
    if (connections?.size === 0) operationConnections.delete(this.storePath)
    this.db.close()
  }
}
