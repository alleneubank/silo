import path from "node:path";
import { privateAccount } from "../src/core/fixtures/private_account";

// Builds a silo that keeps its records in .trial/account instead of ~/.silo,
// so a change can be tried on a computer whose real silo projects are in use.
const outdir = path.resolve(import.meta.dir, "../.trial");
const build = await Bun.build({
  entrypoints: [path.resolve(import.meta.dir, "../src/cli.ts")],
  target: "bun",
  outdir,
  plugins: [privateAccount(path.join(outdir, "account"))],
});
if (!build.success) throw new AggregateError(build.logs, "Trial build failed");
console.log(`Run it from a project folder: bun ${path.join(outdir, "cli.js")} status`);
