import path from "node:path";
import { lstatSync, mkdirSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { z } from "zod";
import { SiloError } from "../utils/errors";
import { LOCKFILE_NAME } from "./constants";

export const ProjectRelativePathSchema = z.string().min(1).max(4096).refine(
  value => /^[A-Za-z0-9_./-]+$/.test(value) && !path.posix.isAbsolute(value) &&
    value.split("/").every(part => part.length > 0 && part !== "." && part !== ".."),
  { message: "Expected a literal project-relative file path without traversal or expansion" },
).brand<"ProjectRelativePath">();

export const FileTargetSchema = z.object({
  path: z.string(),
  base: z.string(),
  parent: z.string(),
  parentDevice: z.string(),
  parentInode: z.string(),
  key: z.string(),
});
export type FileTarget = z.infer<typeof FileTargetSchema>;
export type FileRole = "env" | "lock" | "kubeconfig" | "config";

const directoryIdentity = (directory: string): string | null => {
  try {
    const stat = statSync(directory, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}/${stat.ino}` : null;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
};

const rejectControlDirectory = (directory: string, controls: readonly string[]): void => {
  for (const control of controls) {
    const identity = directoryIdentity(control);
    if (identity !== null) {
      let ancestor = directory;
      for (let depth = 0; depth < 4096; depth++) {
        if (directoryIdentity(ancestor) === identity) throw new SiloError(`PATH_CONFLICT: legacy registry is read-only: ${directory}`, "PATH_CONFLICT");
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        ancestor = parent;
      }
    }
    const parentIdentity = directoryIdentity(path.dirname(control));
    if (parentIdentity !== null && directoryIdentity(path.dirname(directory)) === parentIdentity && path.basename(directory).toLowerCase() === path.basename(control).toLowerCase()) {
      throw new SiloError(`PATH_CONFLICT: legacy registry is read-only: ${directory}`, "PATH_CONFLICT");
    }
  }
};

export const fileIdentity = (file: string): string | null => {
  let stat;
  try {
    stat = lstatSync(file, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new SiloError(`PATH_CONFLICT: expected a regular single-link file: ${file}. Inspect its owner before retrying.`, "PATH_CONFLICT");
  }
  return `${stat.dev}/${stat.ino}`;
};

/** Prepares parents non-destructively; authority is their physical identity. */
export const prepareFileTarget = (basePath: string, relativePath: string, role: FileRole | "sink", protectedDirectories: readonly string[] = []): FileTarget => {
  const relative = ProjectRelativePathSchema.parse(relativePath);
  const components = relative.split("/");
  const leaf = components.at(-1)!;
  const reserved = [LOCKFILE_NAME, ".silo.startup"];
  if (components.some(part => part.toLowerCase() === ".git") ||
    (role !== "lock" && reserved.includes(leaf.toLowerCase()))) {
    throw new SiloError(`PATH_CONFLICT: reserved control path: ${relativePath}`, "PATH_CONFLICT");
  }
  const base = realpathSync(basePath);
  rejectControlDirectory(base, protectedDirectories);
  let parent = base;
  for (const component of components.slice(0, -1)) {
    parent = path.join(parent, component);
    rejectControlDirectory(parent, protectedDirectories);
    try { mkdirSync(parent); } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const stat = lstatSync(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new SiloError(`PATH_CONFLICT: output parent is not a literal directory: ${parent}`, "PATH_CONFLICT");
    }
  }
  const physicalParent = realpathSync(parent);
  const stat = statSync(physicalParent, { bigint: true });
  return {
    path: path.join(physicalParent, leaf), base, parent: physicalParent,
    parentDevice: String(stat.dev), parentInode: String(stat.ino),
    key: `${stat.dev}/${stat.ino}/${leaf.toLowerCase()}`,
  };
};

export const stalePlaceholderDevice = (projectId: string, oldDevice: string): string =>
  oldDevice.startsWith("stale:") ? oldDevice : `stale:${projectId}:${oldDevice}`;

export const parsePhysicalId = (identity: string): { device: string; inode: string } | null => {
  const parts = identity.split("/");
  if (parts.length !== 2 || !/^\d+$/.test(parts[1]!)) return null;
  if (!/^\d+$/.test(parts[0]!) && !/^stale:[^/]+$/.test(parts[0]!)) return null;
  return { device: parts[0]!, inode: parts[1]! };
};

export const rebindDevice = (identity: string, oldDevice: string, newDevice: string): string => {
  const parsed = parsePhysicalId(identity);
  return parsed?.device === oldDevice ? `${newDevice}/${parsed.inode}` : identity;
};

type ParentStatus =
  | { status: "ok"; stat: BigIntStats }
  | { status: "missing"; missingPath: string; existingAncestor: string }
  | { status: "changed"; path: string }
  | { status: "identity-changed"; stat: BigIntStats };

/** Walks literal non-symlink components from base to parent and classifies parent state. */
export const inspectFileParent = (target: FileTarget): ParentStatus => {
  const relative = path.relative(target.base, target.parent);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return { status: "changed", path: target.parent };
  let current = target.base;
  try {
    if (!statSync(current, { bigint: true }).isDirectory()) return { status: "changed", path: current };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", missingPath: current, existingAncestor: path.dirname(current) };
    if (code === "ENOTDIR") return { status: "changed", path: current };
    throw error;
  }
  for (const component of relative ? relative.split(path.sep) : []) {
    const next = path.join(current, component);
    let part;
    try { part = lstatSync(next); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { status: "missing", missingPath: next, existingAncestor: current };
      if (code === "ENOTDIR") return { status: "changed", path: current };
      throw error;
    }
    if (!part.isDirectory() || part.isSymbolicLink()) return { status: "changed", path: next };
    current = next;
  }
  const stat = statSync(target.parent, { bigint: true });
  return String(stat.dev) === target.parentDevice && String(stat.ino) === target.parentInode
    ? { status: "ok", stat }
    : { status: "identity-changed", stat };
};

/** When literal parent path and parent inode match and only st_dev changed, returns the rebound target. */
export const refreshTargetDevice = (target: FileTarget): { target: FileTarget; oldDevice: string; newDevice: string } | null => {
  const state = inspectFileParent(target);
  if (state.status !== "identity-changed" || String(state.stat.ino) !== target.parentInode) return null;
  const newDevice = String(state.stat.dev);
  if (newDevice === target.parentDevice) return null;
  const prefix = `${target.parentDevice}/${target.parentInode}/`;
  if (!target.key.startsWith(prefix)) return null;
  const leaf = target.key.slice(prefix.length);
  return {
    oldDevice: target.parentDevice,
    newDevice,
    target: { ...target, parentDevice: newDevice, key: `${newDevice}/${target.parentInode}/${leaf}` },
  };
};

export const verifyFileParent = (target: FileTarget): void => {
  const state = inspectFileParent(target);
  if (state.status === "ok") return;
  if (state.status === "changed") throw new SiloError(`PATH_CHANGED: output parent changed (symlink or non-directory): ${state.path}. Remove the link or unexpected entry and retry.`, "PATH_CHANGED");
  if (state.status === "missing") throw new SiloError(`PATH_CHANGED: output parent is missing: ${state.missingPath}`, "PATH_CHANGED");
  throw new SiloError(`PATH_CHANGED: output parent identity changed: ${target.parent}`, "PATH_CHANGED");
};
