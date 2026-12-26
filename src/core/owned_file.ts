import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync,
  writeFileSync, writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { SiloError } from "../utils/errors";
import { digest, type FileAuthority, type ProjectOperation } from "./lease_store";
import { fileIdentity, inspectFileParent, verifyFileParent } from "./file_target";
import type { FileReceipt } from "./lease_types";

const MAX_SNAPSHOT_BYTES = 1024 * 1024;

const hashFile = (file: string): string => {
  if (lstatSync(file).size > MAX_SNAPSHOT_BYTES) throw new SiloError(`PATH_CHANGED: oversized snapshot: ${file}`, "PATH_CHANGED");
  return digest(readFileSync(file));
};

const synchronizeParent = (parent: string): void => {
  const fd = openSync(parent, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
};

const matches = (file: string, expected: NonNullable<FileReceipt["published"]> | null): boolean => {
  const identity = fileIdentity(file);
  return expected === null ? identity === null : identity === expected.identity && hashFile(file) === expected.hash;
};

/** Recognizes silo's own two-link state between linkSync(tmp, target) and unlinkSync(tmp). */
const isOwnedTwoLinkPair = (targetPath: string, tempPath: string, expected: NonNullable<FileReceipt["published"]>): boolean => {
  try {
    const tStat = lstatSync(targetPath, { bigint: true });
    const tmpStat = lstatSync(tempPath, { bigint: true });
    if (!tStat.isFile() || !tmpStat.isFile() || tStat.nlink !== 2n || tmpStat.nlink !== 2n) return false;
    const tId = `${tStat.dev}/${tStat.ino}`;
    const tmpId = `${tmpStat.dev}/${tmpStat.ino}`;
    return tId === expected.identity && tmpId === expected.identity && hashFile(targetPath) === expected.hash;
  } catch {
    return false;
  }
};

const NO_HARDLINK_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "EPERM", "EINVAL", "EXDEV"]);

/** Atomically publishes into an absent target without overwriting a racing file; falls back to O_EXCL where hard links are unsupported. */
const publishExclusive = (temporary: string, targetPath: string, expectedIdentity: string): string => {
  const conflict = (cause: unknown) => new SiloError(
    `PATH_CHANGED: ${targetPath} appeared outside silo while writing ${temporary}. Silo will not overwrite or delete it. Save any edits you want to keep, remove ${targetPath}, then rerun silo env or silo down --clean.`,
    "PATH_CHANGED", { cause },
  );
  let linked = false;
  try { linkSync(temporary, targetPath); linked = true; }
  catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "EEXIST") throw conflict(error);
    if (!NO_HARDLINK_CODES.has(code)) throw error;
  }
  if (linked) { unlinkSync(temporary); return expectedIdentity; }
  const bytes = readFileSync(temporary);
  let fd: number;
  try { fd = openSync(targetPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") throw conflict(error);
    throw error;
  }
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const stat = fstatSync(fd, { bigint: true });
    unlinkSync(temporary);
    return `${stat.dev}/${stat.ino}`;
  } finally { closeSync(fd); }
};

/** A receipt-bound snapshot. Paths come only from this operation's committed allocation. */
export class OwnedFile {
  constructor(private readonly owner: FileAuthority) {}

  private receipt(): FileReceipt {
    this.owner.assertCurrent();
    const receipt = this.owner.receipt();
    verifyFileParent(receipt.target);
    return receipt;
  }

  get path(): string { this.owner.assertCurrent(); return this.owner.receipt().target.path; }

  verify(): void {
    const receipt = this.receipt();
    if (receipt.pending) throw new SiloError(`INCOMPLETE_EXPORT: ${receipt.target.path}; resume this owner's export before reallocating`, "INCOMPLETE_EXPORT");
    const identity = fileIdentity(receipt.target.path);
    if (!matches(receipt.target.path, receipt.published)) {
      if (identity === null) {
        const action = receipt.role === "kubeconfig"
          ? "Run silo up to recreate the kubeconfig (after stopping with silo down if needed), or silo down --clean to remove the project."
          : "Run silo env to recreate it, or silo down --clean to remove the project.";
        throw new SiloError(`PATH_CHANGED: ${receipt.target.path} is missing. Silo kept this project's ports and names. ${action}`, "PATH_CHANGED");
      }
      throw new SiloError(`PATH_CHANGED: ${receipt.target.path} was changed or replaced outside silo. Silo will not overwrite or delete it. Save any edits you want to keep, remove ${receipt.target.path}, then rerun silo env or silo down --clean.`, "PATH_CHANGED");
    }
  }

  /** Completes only the recorded publish/unlink (or discards a pending publish on clean), or clears an absent file below a proved root. */
  recover(discardPendingPublish = false): boolean {
    this.owner.assertCurrent();
    let receipt = this.owner.receipt();
    const parentState = inspectFileParent(receipt.target);
    const commit = (published: FileReceipt["published"], pending: FileReceipt["pending"] = null, dir = receipt.target.parent) => {
      synchronizeParent(dir);
      this.owner.checkpoint({ ...receipt, published, pending });
    };
    if (parentState.status === "missing" && parentState.missingPath !== receipt.target.base) {
      if (receipt.published === null && receipt.pending === null) return false;
      this.owner.assertAbsentAllowed();
      this.owner.assertRemoving();
      commit(null, null, parentState.existingAncestor);
      return false;
    }
    if (parentState.status === "identity-changed") {
      if (fileIdentity(receipt.target.path) !== null) {
        throw new SiloError(`PATH_CHANGED: ${receipt.target.path} exists inside a changed folder (${receipt.target.parent}). Silo will not overwrite or delete it. Save any edits you want to keep, remove ${receipt.target.path}, then rerun silo env or silo down --clean.`, "PATH_CHANGED");
      }
      const rebound = this.owner.syncParent(false);
      if (rebound) receipt = rebound;
      else if (receipt.published !== null || receipt.pending !== null) this.owner.assertAbsentAllowed();
    }
    verifyFileParent(receipt.target);
    const pending = receipt.pending;
    if (!pending) {
      if (receipt.published !== null && fileIdentity(receipt.target.path) === null) {
        this.owner.assertAbsentAllowed();
        this.owner.assertRemoving();
        commit(null);
        return false;
      }
      this.verify();
      return false;
    }
    if (pending.action === "publish") {
      if (discardPendingPublish) this.owner.assertRemoving();
      else this.owner.assertPublishing();
      const expected = { identity: pending.identity, hash: pending.hash, generation: this.owner.generation };
      if (isOwnedTwoLinkPair(receipt.target.path, pending.temporary, expected)) { unlinkSync(pending.temporary); commit(expected); return true; }
      if (matches(receipt.target.path, expected)) { commit(expected); return true; }
      const targetId = fileIdentity(receipt.target.path);
      const tempId = fileIdentity(pending.temporary);
      if (discardPendingPublish) {
        if (tempId !== null) {
          if (!matches(pending.temporary, expected)) {
            throw new SiloError(`PATH_CHANGED: temporary file ${pending.temporary} was changed or replaced outside silo. Silo will not delete it. Save any edits you want to keep, remove ${pending.temporary}, then rerun silo down --clean.`, "PATH_CHANGED");
          }
          unlinkSync(pending.temporary);
        }
        commit(receipt.published);
        return this.recover(false);
      }
      if (tempId === null) {
        if (targetId === null) { this.owner.assertAbsentAllowed(); commit(null); return false; }
        if (matches(receipt.target.path, receipt.published)) { this.owner.checkpoint({ ...receipt, pending: null }); return false; }
        throw new SiloError(`PATH_CHANGED: ${receipt.target.path} was changed or replaced outside silo during an interrupted write (temporary file ${pending.temporary} is missing). Silo will not overwrite or delete it. Save any edits you want to keep, remove ${receipt.target.path}, then rerun silo env or silo down --clean.`, "PATH_CHANGED");
      }
      if (matches(pending.temporary, expected)) {
        if (targetId === null) {
          if (receipt.published !== null) this.owner.assertAbsentAllowed();
          commit({ ...expected, identity: publishExclusive(pending.temporary, receipt.target.path, expected.identity) });
          return true;
        }
        if (receipt.published !== null && matches(receipt.target.path, receipt.published)) {
          renameSync(pending.temporary, receipt.target.path);
          commit(expected);
          return true;
        }
      }
      throw new SiloError(`PATH_CHANGED: ${receipt.target.path} or its temporary file ${pending.temporary} was changed or replaced outside silo during an interrupted write. Silo will not overwrite or delete it. Save any edits you want to keep, remove the unexpected file, then rerun silo env or silo down --clean.`, "PATH_CHANGED");
    }
    this.owner.assertRemoving();
    if (fileIdentity(receipt.target.path) !== null) {
      if (!matches(receipt.target.path, receipt.published)) {
        throw new SiloError(`PATH_CHANGED: ${receipt.target.path} was changed or replaced outside silo before cleanup finished. Silo will not delete it. Save any edits you want to keep, remove ${receipt.target.path}, then rerun silo down --clean.`, "PATH_CHANGED");
      }
      unlinkSync(receipt.target.path);
    }
    commit(null);
    return false;
  }

  publish(content: string): boolean {
    this.owner.assertPublishing();
    if (Buffer.byteLength(content) > MAX_SNAPSHOT_BYTES) throw new SiloError("Snapshot exceeds 1 MiB", "SNAPSHOT_TOO_LARGE");
    this.owner.syncParent(true);
    const recoveredWrite = this.recover();
    const receipt = this.receipt();
    const hash = digest(content);
    if (receipt.published?.hash === hash && receipt.published.generation === this.owner.generation) return recoveredWrite;
    const temporary = path.join(receipt.target.parent, `.silo-${this.owner.projectId}-${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    let checkpointed = false;
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
      const identity = fileIdentity(temporary)!;
      this.verify();
      this.owner.checkpoint({ ...receipt, pending: { action: "publish", temporary, identity, hash } });
      checkpointed = true;
    } finally {
      closeSync(fd);
      if (!checkpointed) unlinkSync(temporary);
    }
    this.recover();
    return true;
  }

  remove(): void {
    this.owner.assertRemoving();
    this.recover(true);
    const receipt = this.owner.receipt();
    if (receipt.published === null) return;
    verifyFileParent(receipt.target);
    this.owner.checkpoint({ ...receipt, pending: { action: "delete" } });
    this.recover();
  }
}

/** CI sinks authorize append only. An interrupted append keeps an uncertainty receipt. */
export const appendSink = (owner: ProjectOperation, file: string, content: string): void => {
  if (Buffer.byteLength(content) > MAX_SNAPSHOT_BYTES) throw new SiloError("CI export exceeds 1 MiB", "SNAPSHOT_TOO_LARGE");
  const resolved = path.resolve(file);
  const target = owner.prepareTarget(path.dirname(resolved), path.basename(resolved), "sink");
  verifyFileParent(target);
  const before = fileIdentity(target.path);
  owner.claimSink(target);
  const fd = openSync(target.path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    owner.assertCurrent();
    verifyFileParent(target);
    const stat = fstatSync(fd, { bigint: true });
    const identity = `${stat.dev}/${stat.ino}`;
    if (!stat.isFile() || stat.nlink !== 1n || fileIdentity(target.path) !== identity || (before !== null && identity !== before)) {
      throw new SiloError("PATH_CHANGED: CI sink was replaced", "PATH_CHANGED");
    }
    const written = writeSync(fd, content, undefined, "utf8");
    if (written !== Buffer.byteLength(content)) {
      throw new SiloError(`INCOMPLETE_EXPORT: CI append wrote ${written} of ${Buffer.byteLength(content)} bytes; sink ownership remains uncertain: ${target.path}. Inspect the runner file before any further export.`, "INCOMPLETE_EXPORT");
    }
    fsyncSync(fd);
    if (fileIdentity(target.path) !== identity) throw new SiloError("PATH_CHANGED: CI sink changed during append", "PATH_CHANGED");
  } finally { closeSync(fd); }
  owner.completeSink(target);
};
