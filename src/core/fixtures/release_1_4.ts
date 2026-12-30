import { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { STORE_BUSY_TIMEOUT_MS } from '../constants'
import { digest } from '../lease_store'
import { AllocationSchema, FileReceiptSchema, LaunchSchema } from '../lease_types'

const identityOf = (launch: object): string => {
  const { supervisorPid } = z.object({ supervisorPid: z.number() }).parse(launch)
  return Bun.spawnSync(
    ['ps', '-ww', '-p', String(supervisorPid), '-o', 'uid=,pgid=,lstart=,command='],
    { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
  )
    .stdout.toString()
    .trim()
}

/** Rewrites every project as silo 1.4 stored it, on a disk that has since got another number. */
export const storeAsRelease14 = (storePath: string): void => {
  const db = new Database(storePath)
  try {
    // The project's own silo may still run and write.
    db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS}`)
    db.transaction(() => {
      db.query("UPDATE projects SET physical_root = '99/' || rowid").run()
      const files = db
        .query<{ rowid: number; project_id: string; generation: number; receipt: string }, []>(
          'SELECT rowid, project_id, generation, receipt FROM files',
        )
        .all()
      for (const file of files) {
        const { role, target } = FileReceiptSchema.parse(JSON.parse(file.receipt))
        const key = `99/${file.rowid}/${path.basename(target.path).toLowerCase()}`
        const published = existsSync(target.path)
          ? {
              identity: `99/${file.rowid}`,
              hash: digest(readFileSync(target.path)),
              generation: file.generation,
            }
          : null
        const receipt = {
          role,
          target: { ...target, parentDevice: '99', parentInode: String(file.rowid), key },
          published,
          pending: null,
        }
        db.query('UPDATE files SET receipt = ? WHERE rowid = ?').run(
          JSON.stringify(receipt),
          file.rowid,
        )
        db.query(
          "INSERT INTO claims (domain, resource, project_id, generation) VALUES ('file-target', ?, ?, ?)",
        ).run(key, file.project_id, file.generation)
      }
      for (const { rowid, snapshot } of db
        .query<{ rowid: number; snapshot: string }, []>('SELECT rowid, snapshot FROM allocations')
        .all()) {
        const {
          lifecycle: { start, cleanup },
          ...rest
        } = AllocationSchema.parse(JSON.parse(snapshot))
        db.query('UPDATE allocations SET snapshot = ?, phase = ? WHERE rowid = ?').run(
          JSON.stringify(rest),
          start ? 'retained' : cleanup ? 'stopped' : 'reserved',
          rowid,
        )
      }
      for (const { rowid, receipt } of db
        .query<{ rowid: number; receipt: string }, []>('SELECT rowid, receipt FROM launches')
        .all()) {
        const { phase, ...launch } = LaunchSchema.parse(JSON.parse(receipt))
        const nobody = {
          supervisorPid: null,
          leaderPid: null,
          groupId: null,
          supervisorIdentity: null,
          exitCode: null,
        }
        const stored =
          phase === 'planned'
            ? { phase, ...nobody, terminal: false, reconciled: false }
            : phase === 'running'
              ? {
                  phase: 'granted',
                  supervisorIdentity: identityOf(launch),
                  exitCode: null,
                  terminal: false,
                  reconciled: false,
                }
              : {
                  phase: 'exited',
                  supervisorPid: 2,
                  leaderPid: 2,
                  groupId: 2,
                  supervisorIdentity: 'recorded by 1.4',
                  started: true,
                  terminal: true,
                  reconciled: true,
                }
        db.query('UPDATE launches SET receipt = ? WHERE rowid = ?').run(
          JSON.stringify({ ...launch, effect: 'workload', ...stored }),
          rowid,
        )
      }
    }).immediate()
  } finally {
    db.close()
  }
}
