import path from "node:path";

/**
 * Replaces the native account lookup (`allocation_domain.ts`) so the code it
 * loads into resolves the account home, and the lease store and bundled
 * Janitor beneath it, to `account` instead of the real `~/.silo`. Pass it to
 * `Bun.build` for a bundle or standalone build, or register it with
 * `Bun.plugin` in a `--preload` module for a source run.
 */
export const privateAccount = (account: string): Bun.BunPlugin => ({
  name: "private-account",
  setup(build) {
    build.onLoad({ filter: /\/allocation_domain\.ts$/ }, () => ({
      contents: `export const accountHome = () => ${JSON.stringify(account)}; export const accountStorePath = () => ${JSON.stringify(path.join(account, ".silo", "leases.sqlite"))};`,
      loader: "ts",
    }));
  },
});
