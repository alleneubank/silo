import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { digest } from "../lease_store";
import { FileReceiptSchema } from "../lease_types";

/** Rewrites every project as silo 1.4 stored it, on a disk that has since got another number. */
export const storeAsRelease14 = (storePath: string): void => {
  const db = new Database(storePath);
  try {
    db.query("UPDATE projects SET physical_root = '99/' || rowid").run();
    const files = db.query<{ rowid: number; project_id: string; generation: number; receipt: string }, []>("SELECT rowid, project_id, generation, receipt FROM files").all();
    for (const file of files) {
      const { role, target } = FileReceiptSchema.parse(JSON.parse(file.receipt));
      const key = `99/${file.rowid}/${path.basename(target.path).toLowerCase()}`;
      const published = existsSync(target.path) ? { identity: `99/${file.rowid}`, hash: digest(readFileSync(target.path)), generation: file.generation } : null;
      const receipt = { role, target: { ...target, parentDevice: "99", parentInode: String(file.rowid), key }, published, pending: null };
      db.query("UPDATE files SET receipt = ? WHERE rowid = ?").run(JSON.stringify(receipt), file.rowid);
      db.query("INSERT INTO claims (domain, resource, project_id, generation) VALUES ('file-target', ?, ?, ?)").run(key, file.project_id, file.generation);
    }
  } finally { db.close(); }
};
