import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await fs.readFile(path.join(extensionRoot, "package.json"), "utf8"));
const source = await fs.readFile(path.join(extensionRoot, "src", "extension.ts"), "utf8");

const expectedCommands = [
  "tokendiet.scanCurrentWorkspace",
  "tokendiet.packContext",
  "tokendiet.showSavings"
];

test("manifest contributes every public command and activation event", () => {
  const contributed = manifest.contributes.commands.map((entry) => entry.command);
  assert.deepEqual(contributed, expectedCommands);
  assert.deepEqual(
    manifest.activationEvents,
    expectedCommands.map((command) => `onCommand:${command}`)
  );
});

test("extension registers commands and keeps runtime dependencies empty", () => {
  for (const command of expectedCommands) assert.match(source, new RegExp(command.replaceAll(".", "\\.")));
  assert.equal(manifest.dependencies, undefined);
  assert.match(source, /spawn\(/);
  assert.doesNotMatch(source, /exec(?:File|Sync)?\(/);
});

test("compiled entry point and package documentation are publishable", async () => {
  assert.equal(manifest.main, "./dist/extension.js");
  for (const file of ["README.md", "CHANGELOG.md", "LICENSE", ".vscodeignore"]) {
    const stat = await fs.stat(path.join(extensionRoot, file));
    assert.ok(stat.size > 0, `${file} should not be empty`);
  }
});
