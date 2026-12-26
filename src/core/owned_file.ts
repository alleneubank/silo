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

/**
 * Publishes complete bytes into an absent target; false means a foreign file appeared there first.
 * WAIVER(exclusive publish without hard links): the rename may replace a file created after the
 * check. An exclusive create would leave a partial file when it is cut off. Permanent: Bun has no exclusive rename.
 */
const publishIntoAbsent = (temporary: string, targetPath: string): boolean => {
  try { linkSync(temporary, targetPath); }
  catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    if (code === "EEXIST") return false;
    if (!NO_HARDLINK_CODES.has(code)) throw error;
    if (fileIdentity(targetPath) !== null) return false;
    renameSync(temporary, targetPath);
    return true;
  }
  unlinkSync(temporary);
  return true;
};

/** A receipt-bound snapshot. Paths come only from this operation's committed allocation. */
export class OwnedFile {
  constructor(private readonly owner: FileAuthority) {}

  private receipt(): FileReceipt {
    this.owner.assertCurrent();
    const receipt = this.owner.receipt();
    if (inspectFileParent(receipt.target).status !== "ok") throw this.problem(receipt);
    return receipt;
  }

  private problem(receipt: FileReceipt): SiloError {
    const { path: file } = receipt.target;
    return this.owner.problem() ?? new SiloError(`PATH_CHANGED: ${file} is missing. Silo kept this project's ports and names. ${receipt.role === "kubeconfig"
      ? "Run silo up to recreate the kubeconfig (after stopping with silo down if needed), or silo down --clean to remove the project."
      : "Run silo env to recreate it, or silo down --clean to remove the project."}`, "PATH_CHANGED");
  }

  get path(): string { this.owner.assertCurrent(); return this.owner.receipt().target.path; }

  verify(): void {
    const receipt = this.receipt();
    if (receipt.pending) throw new SiloError(`INCOMPLETE_EXPORT: ${receipt.target.path}; resume this owner's export before reallocating`, "INCOMPLETE_EXPORT");
    if (!matches(receipt.target.path, receipt.published)) throw this.problem(receipt);
  }

  /**
   * Clears a proved deletion, or completes only the recorded publish/unlink, never an unrecognized replacement.
   * `discardPublish` drops silo's own unfinished write instead. Returns whether a publish completed.
   */
  recover(discardPublish = false): boolean {
    const { published, pending, target } = this.owner.follow(false);
    if (published === null && pending === null && inspectFileParent(target).status === "missing") return false;
    const receipt = this.receipt();
    if (!pending) { this.verify(); return false; }
    const commit = (next: FileReceipt["published"]): void => {
      synchronizeParent(target.parent);
      this.owner.checkpoint({ ...receipt, published: next, pending: null });
    };
    if (pending.action === "delete") {
      this.owner.assertRemoving();
      if (fileIdentity(target.path) !== null) {
        if (!matches(target.path, published)) throw this.problem(receipt);
        unlinkSync(target.path);
      }
      commit(null);
      return false;
    }
    if (discardPublish) this.owner.assertRemoving();
    else this.owner.assertPublishing();
    const expected = { identity: pending.identity, hash: pending.hash, generation: this.owner.generation };
    if (isOwnedTwoLinkPair(target.path, pending.temporary, expected)) unlinkSync(pending.temporary);
    if (matches(target.path, expected)) { commit(expected); return true; }
    if (fileIdentity(pending.temporary) === null && published !== null && matches(target.path, published)) { commit(published); return false; }
    if (!matches(pending.temporary, expected)) throw this.problem(receipt);
    if (discardPublish) {
      unlinkSync(pending.temporary);
      commit(published);
      return this.recover();
    }
    if (fileIdentity(target.path) === null) {
      if (!publishIntoAbsent(pending.temporary, target.path)) throw this.problem(receipt);
    } else {
      if (!matches(target.path, published)) throw this.problem(receipt);
      renameSync(pending.temporary, target.path);
    }
    commit({ ...expected, identity: fileIdentity(target.path)! });
    return true;
  }

  publish(content: string): boolean {
    this.owner.assertPublishing();
    if (Buffer.byteLength(content) > MAX_SNAPSHOT_BYTES) throw new SiloError("Snapshot exceeds 1 MiB", "SNAPSHOT_TOO_LARGE");
    this.owner.follow(true);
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
