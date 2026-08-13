import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildContext, estimateTokens, redactSecrets, renderMarkdown } from "../dist/core.js";

test("estimates multilingual text without returning zero", () => {
  assert.ok(estimateTokens("hello 世界") >= 3);
});

test("selects task-relevant source and ignores dependencies", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-"));
  await fs.mkdir(path.join(root, "src"));
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "src", "payment.ts"), "export function refundPayment() { return 'refund'; }");
  await fs.writeFile(path.join(root, "src", "avatar.ts"), "export function resizeAvatar() {}");
  await fs.writeFile(path.join(root, "node_modules", "noise.js"), "refund ".repeat(1000));
  const result = await buildContext(root, "fix payment refund", 500);
  assert.equal(result.selected[0].path, "src/payment.ts");
  assert.ok(!result.selected.some((item) => item.path.includes("node_modules")));
  assert.match(renderMarkdown(result), /refundPayment/);
});

test("honors the token budget", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-budget-"));
  await fs.writeFile(path.join(root, "large.ts"), "searchTerm ".repeat(500));
  await fs.writeFile(path.join(root, "small.ts"), "searchTerm");
  const result = await buildContext(root, "searchTerm", 100);
  assert.ok(result.selectedTokens <= 100);
  assert.ok(estimateTokens(renderMarkdown(result)) <= 100);
  assert.ok(result.selected.length >= 1);
});

test("never selects a marker-only excerpt for an oversized relevant line", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-long-line-"));
  await fs.writeFile(path.join(root, "refund-config.txt"), `refund=${"x".repeat(5000)}`);
  const result = await buildContext(root, "refund", 300);
  assert.equal(result.selected.length, 0);
});

test("redacts secrets in task text and common credential formats", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-task-secret-"));
  await fs.writeFile(path.join(root, "auth.md"), "authentication settings");
  const result = await buildContext(root, "fix authorization=Bearer abcdefghijklmnopqrstuvwxyz", 500);
  const rendered = renderMarkdown(result);
  assert.doesNotMatch(rendered, /abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(redactSecrets("passwd=very-secret-value"), /very-secret-value/);
  assert.doesNotMatch(redactSecrets("DATABASE_URL=postgres:\/\/user:pass@db.example/app"), /postgres:/);
  assert.doesNotMatch(redactSecrets("-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----"), /secret/);
});

test("rejects non-finite library budgets", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-invalid-budget-"));
  await fs.writeFile(path.join(root, "source.ts"), "export function source() {}");
  await assert.rejects(buildContext(root, "source", Number.NaN), /finite/);
});

test("accounts for an empty pack header and rejects a task that cannot fit", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-empty-pack-"));
  const result = await buildContext(root, "small task", 100);
  assert.equal(result.selected.length, 0);
  assert.equal(result.selectedTokens, estimateTokens(renderMarkdown(result)));
  await assert.rejects(buildContext(root, "secret-free very long task ".repeat(100), 100), /header exceed/);
});

test("uses tokendiet ignore rules", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-ignore-"));
  await fs.mkdir(path.join(root, "fixtures"));
  await fs.writeFile(path.join(root, ".tokendietignore"), "fixtures/**\n");
  await fs.writeFile(path.join(root, "fixtures", "secret.ts"), "billing billing billing");
  await fs.writeFile(path.join(root, "billing.ts"), "billing");
  const result = await buildContext(root, "billing", 500);
  assert.ok(!result.selected.some((item) => item.path.startsWith("fixtures/")));
});

test("redacts common credentials from generated context", () => {
  assert.doesNotMatch(redactSecrets("api_key=super-secret-value"), /super-secret-value/);
  assert.doesNotMatch(redactSecrets("const key = 'ghp_abcdefghijklmnopqrstuvwxyz1234'"), /ghp_/);
});

test("extracts relevant lines from oversized files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-excerpt-"));
  const content = `${"unrelated line\n".repeat(500)}function processInvoice() { return 'invoice'; }\n${"more noise\n".repeat(500)}`;
  await fs.writeFile(path.join(root, "billing.ts"), content);
  const result = await buildContext(root, "invoice", 600);
  assert.match(result.selected[0].content, /processInvoice/);
  assert.ok(result.selected[0].tokens < result.selected[0].originalTokens);
});
