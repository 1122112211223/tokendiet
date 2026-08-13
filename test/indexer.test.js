import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { indexRepository, scoreIndexedFile } from "../dist/indexer.js";
import { recordRead } from "../dist/tracker.js";

test("reuses unchanged files and only reindexes changes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-index-"));
  await fs.writeFile(path.join(root, "billing.ts"), "export function createInvoice() { return 'invoice'; }");
  await fs.writeFile(path.join(root, "profile.ts"), "export function avatar() { return 'avatar'; }");
  const first = await indexRepository(root);
  assert.equal(first.stats.indexed, 2);
  const second = await indexRepository(root);
  assert.equal(second.stats.reused, 2);
  assert.equal(second.stats.indexed, 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fs.writeFile(path.join(root, "billing.ts"), "export function refundInvoice() { return 'refund'; }");
  const third = await indexRepository(root);
  assert.equal(third.stats.indexed, 1);
  assert.equal(third.stats.reused, 1);
});

test("index stores fingerprints and frequencies, not source content", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-safe-index-"));
  await fs.writeFile(path.join(root, "auth.ts"), "const api_key = 'private-example-value'; const DATABASE_URL='postgres://user:pass@db/app'; authenticate();");
  const index = await indexRepository(root);
  const serialized = await fs.readFile(path.join(root, ".tokendiet", "index-v2.json"), "utf8");
  assert.doesNotMatch(serialized, /private-example-value/);
  assert.doesNotMatch(serialized, /postgres|user:pass/);
  assert.match(index.files[0].hash, /^[0-9a-f]{16}$/);
  assert.ok(scoreIndexedFile(index.files[0], ["authenticate"]).score > 0);
});

test("refuses a .tokendiet state directory that is a symbolic link", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-index-safe-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-index-outside-"));
  await fs.writeFile(path.join(root, "source.ts"), "export const source = true;");
  await fs.symlink(outside, path.join(root, ".tokendiet"));
  await assert.rejects(indexRepository(root), /real directory/);
  await assert.rejects(fs.access(path.join(outside, "index-v2.json")));
});

test("initializes shared state safely across concurrent index and trace writers", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-concurrent-state-"));
  await fs.writeFile(path.join(root, "source.ts"), "export const source = true;");
  const operations = Array.from({ length: 12 }, (_, index) => index % 2 === 0
    ? indexRepository(root, { force: true })
    : recordRead(root, { session: `session-${index}`, agent: "cli", path: "source.ts" }));
  await Promise.all(operations);
  const state = await fs.lstat(path.join(root, ".tokendiet"));
  assert.equal(state.isDirectory(), true);
  const serialized = await fs.readFile(path.join(root, ".tokendiet", "index-v2.json"), "utf8");
  assert.doesNotThrow(() => JSON.parse(serialized));
});
