import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { privateAccount } from "./private_account";

// `bun test` preload: code the suite runs in-process resolves the account home
// to a per-run directory, so it never writes the real ~/.silo.
const account = mkdtempSync(path.join(os.tmpdir(), "silo-test-account-"));
void Bun.plugin(privateAccount(account));
afterAll(() => { rmSync(account, { recursive: true }); });
