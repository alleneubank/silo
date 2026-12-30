import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { privateAccount } from "./private_account";

// `bun test` preload: code the suite runs in-process resolves the account home
// to a per-run directory, so it never writes the real ~/.silo.
const account = mkdtempSync(path.join(os.tmpdir(), "silo-test-account-"));
void Bun.plugin(privateAccount(account));
// What silo exports to GitHub in a test must not reach the later steps of the job that runs the tests.
if (process.env.GITHUB_ENV) process.env.GITHUB_ENV = path.join(account, "github.env");
afterAll(() => { rmSync(account, { recursive: true }); });
