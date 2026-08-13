import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildTraceReport, recordRead } from "../dist/tracker.js";

test("reports repeated reads within a session as avoidable context", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-trace-"));
  await fs.writeFile(path.join(root, "large.ts"), "export const context = true;\n".repeat(50));
  await recordRead(root, { session: "session-a", agent: "codex", path: "large.ts" });
  await recordRead(root, { session: "session-a", agent: "codex", path: "large.ts" });
  await recordRead(root, { session: "session-b", agent: "claude", path: "large.ts" });
  const report = await buildTraceReport(root);
  assert.equal(report.events, 3);
  assert.equal(report.duplicateReads, 1);
  assert.equal(report.duplicates[0].reads, 2);
  assert.ok(report.estimatedWastedTokens > 0);
});

test("refuses external files and symlinks that escape the project", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-trace-safe-"));
  const outside = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-trace-outside-")), "secret.txt");
  await fs.writeFile(outside, "not project context");
  await assert.rejects(recordRead(root, { session: "session-a", agent: "cli", path: outside }), /inside the project/);
  await fs.symlink(outside, path.join(root, "escaped.txt"));
  await assert.rejects(recordRead(root, { session: "session-a", agent: "cli", path: "escaped.txt" }), /inside the project/);
  assert.equal((await buildTraceReport(root)).events, 0);
});

test("refuses state symlinks for trace reads and writes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-trace-state-safe-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-trace-state-outside-"));
  await fs.writeFile(path.join(root, "source.ts"), "export const source = true;");
  await fs.symlink(outside, path.join(root, ".tokendiet"));
  await assert.rejects(recordRead(root, { session: "session-a", agent: "cli", path: "source.ts" }), /real directory/);
  assert.equal((await buildTraceReport(root)).events, 0);
  await assert.rejects(fs.access(path.join(outside, "reads.ndjson")));
});
