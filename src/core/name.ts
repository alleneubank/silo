import path from "path";
import { createHash } from "node:crypto";
import {
  K3D_CLUSTER_NAME_HASH_LENGTH,
  K3D_CLUSTER_NAME_MAX_LENGTH,
  K3D_CLUSTER_NAME_SUFFIX_LENGTH,
} from "./constants";

const MAX_NAME_LENGTH = 63;

const sanitize = (input: string): string => {
  const lowered = input.toLowerCase();
  const replaced = lowered.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-");
  const trimmed = replaced.replace(/^-+|-+$/g, "");
  const limited = trimmed.slice(0, MAX_NAME_LENGTH).replace(/-+$/g, "");
  return limited.length > 0 ? limited : "instance";
};

const NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const NAME_SUFFIX_LENGTH = 4;

const hashName = (input: string): string =>
  createHash("sha256").update(input).digest("hex");

const derivedCharacters = (input: string): string =>
  Array.from(createHash("sha256").update(input).digest().subarray(0, NAME_SUFFIX_LENGTH))
    .map((byte) => NAME_ALPHABET[byte % NAME_ALPHABET.length])
    .join("");

export const sanitizeName = (input: string): string => sanitize(input);

/** The same folder always gets the same name; a later attempt is for a name that is taken. */
export const generateName = (projectRoot: string, attempt: number): string => {
  const suffix = derivedCharacters(`${projectRoot}\0${attempt}`);
  const folder = sanitize(path.basename(projectRoot))
    .slice(0, MAX_NAME_LENGTH - 1 - NAME_SUFFIX_LENGTH)
    .replace(/-+$/g, "");
  return `${folder}-${suffix}`;
};

const pickSuffix = (name: string): string => {
  const parts = name.split("-").filter(Boolean);
  const tail = parts.at(-1) ?? name;
  return tail.slice(-K3D_CLUSTER_NAME_SUFFIX_LENGTH);
};

export const shortenK3dClusterName = (name: string): string => {
  if (name.length <= K3D_CLUSTER_NAME_MAX_LENGTH) {
    return name;
  }

  const hash = hashName(name).slice(0, K3D_CLUSTER_NAME_HASH_LENGTH);
  const suffix = pickSuffix(name);
  const reserved = hash.length + suffix.length + 2;
  const prefixMax = Math.max(1, K3D_CLUSTER_NAME_MAX_LENGTH - reserved);
  const prefix = name.slice(0, prefixMax).replace(/-+$/g, "");
  const safePrefix = prefix.length > 0 ? prefix : name.slice(0, prefixMax);

  return `${safePrefix}-${hash}-${suffix}`;
};
