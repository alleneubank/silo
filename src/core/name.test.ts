import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  K3D_CLUSTER_NAME_HASH_LENGTH,
  K3D_CLUSTER_NAME_MAX_LENGTH,
  K3D_CLUSTER_NAME_SUFFIX_LENGTH,
} from "./constants";
import { generateName, sanitizeName, shortenK3dClusterName } from "./name";

describe("sanitizeName", () => {
  test("normalizes case and replaces invalid characters", () => {
    expect(sanitizeName(" Feature_X ")).toBe("feature-x");
  });

  test("returns fallback for empty input", () => {
    expect(sanitizeName("---")).toBe("instance");
  });
});

describe("generateName", () => {
  test("depends on the whole path of the folder and on the attempt", () => {
    const name = generateName("/work/one/App", 0);
    expect(name).toMatch(/^app-[a-z0-9]{4}$/);
    expect(generateName("/work/one/App", 0)).toBe(name);
    expect(generateName("/work/two/App", 0)).not.toBe(name);
    expect(generateName("/work/one/App", 1)).not.toBe(name);
  });

  test("a long folder name keeps the derived characters", () => {
    const folder = "a".repeat(80);
    const names = [generateName(`/one/${folder}`, 0), generateName(`/two/${folder}`, 0)];
    expect(new Set(names).size).toBe(2);
    for (const name of names) {
      expect(name).toMatch(/^a{58}-[a-z0-9]{4}$/);
      expect(sanitizeName(name)).toBe(name);
    }
  });
});

describe("shortenK3dClusterName", () => {
  test("returns original name when within limit", () => {
    const name = "localnet-dev";
    expect(shortenK3dClusterName(name)).toBe(name);
  });

  test("shortens long names with hash and suffix", () => {
    const name = "myproject-my-feature-branch-implementation-6usm";
    const shortened = shortenK3dClusterName(name);
    const expectedHash = createHash("sha256")
      .update(name)
      .digest("hex")
      .slice(0, K3D_CLUSTER_NAME_HASH_LENGTH);
    const suffix = name.split("-").filter(Boolean).at(-1) ?? name;
    const expectedSuffix = suffix.slice(-K3D_CLUSTER_NAME_SUFFIX_LENGTH);

    expect(shortened.length).toBeLessThanOrEqual(K3D_CLUSTER_NAME_MAX_LENGTH);
    expect(shortened.endsWith(`-${expectedHash}-${expectedSuffix}`)).toBe(true);
  });

  test("produces distinct names for long inputs with shared prefix/suffix", () => {
    const nameA = "myproject-my-feature-branch-implementation-alpha-6usm";
    const nameB = "myproject-my-feature-branch-implementation-bravo-6usm";
    const shortenedA = shortenK3dClusterName(nameA);
    const shortenedB = shortenK3dClusterName(nameB);

    expect(shortenedA.length).toBeLessThanOrEqual(K3D_CLUSTER_NAME_MAX_LENGTH);
    expect(shortenedB.length).toBeLessThanOrEqual(K3D_CLUSTER_NAME_MAX_LENGTH);
    expect(shortenedA).not.toBe(shortenedB);
  });
});
