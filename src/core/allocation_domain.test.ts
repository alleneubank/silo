import { expect, test } from "bun:test";
import path from "node:path";

// The suite's preload replaces the account lookup in this process, so the
// native lookup is observed in fresh processes that load the real module.
const nativeStorePath = (env: NodeJS.ProcessEnv): string => {
  const source = path.join(import.meta.dir, "allocation_domain.ts");
  const result = Bun.spawnSync([process.execPath, "-e", `import {accountStorePath} from ${JSON.stringify(source)}; console.log(accountStorePath())`], {
    env, stdout: "pipe", stderr: "pipe",
  });
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
  return result.stdout.toString().trim();
};

test("native account store is invariant under a scrubbed HOME", () => {
  const scrubbed = nativeStorePath({
    ...process.env,
    HOME: "/unrelated-invoking-home",
    SILO_PORT_REGISTRY_DIR: "/unrelated-old-registry",
  });
  expect(scrubbed).toBe(nativeStorePath(process.env));
  expect(path.isAbsolute(scrubbed)).toBe(true);
  expect(scrubbed).not.toContain("/unrelated-invoking-home");
});
