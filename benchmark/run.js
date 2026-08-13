import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildContext } from "../dist/core.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-benchmark-"));
await fs.mkdir(path.join(root, "src", "payments"), { recursive: true });
await fs.mkdir(path.join(root, "src", "profiles"), { recursive: true });
await fs.mkdir(path.join(root, "docs"));

await fs.writeFile(path.join(root, "src", "payments", "charge.ts"), `
export async function chargePayment(id: string) {
  // Idempotency prevents a retry from creating a duplicate charge.
  return gateway.charge({ idempotencyKey: id });
}
`);
await fs.writeFile(path.join(root, "src", "payments", "charge.test.ts"), `
test("does not create a duplicate charge on retry", async () => {
  await chargePayment("order-1"); await chargePayment("order-1");
});
`);
for (let index = 0; index < 80; index++) {
  await fs.writeFile(path.join(root, "src", "profiles", `avatar-${index}.ts`),
    `export function resizeAvatar${index}() { return "profile image ${"x".repeat(600)}"; }`);
}
await fs.writeFile(path.join(root, "docs", "architecture.md"), "general architecture\n".repeat(1000));

const result = await buildContext(root, "fix duplicate payment charge on retry", 1000);
const reduction = 100 - result.selectedTokens / result.scannedTokens * 100;
const required = ["src/payments/charge.ts", "src/payments/charge.test.ts"];
const selected = new Set(result.selected.map((file) => file.path));
const recall = required.filter((file) => selected.has(file)).length / required.length;
const anchors = ["chargePayment", "duplicate charge"];
const retained = result.selected.map((file) => file.content).join("\n");
const anchorRecall = anchors.filter((anchor) => retained.includes(anchor)).length / anchors.length;

console.log(JSON.stringify({
  fixtureFiles: result.scannedFiles,
  baselineTokens: result.scannedTokens,
  selectedTokens: result.selectedTokens,
  reductionPercent: Number(reduction.toFixed(1)),
  requiredFileRecall: recall,
  requiredAnchorRecall: anchorRecall
}, null, 2));

if (reduction < 90 || recall < 1 || anchorRecall < 1) {
  console.error("Benchmark regression: expected >90% reduction and 100% required-file plus source-anchor recall.");
  process.exitCode = 1;
}
