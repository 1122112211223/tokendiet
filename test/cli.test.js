import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("prints the package version through both version flags", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  for (const flag of ["--version", "-v"]) {
    const { stdout } = await run(process.execPath, [path.join(root, "dist", "cli.js"), flag]);
    assert.equal(stdout.trim(), manifest.version);
  }
});
