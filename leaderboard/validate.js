import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(await fs.readFile(path.join(root, "..", "package.json"), "utf8"));
const benchmarks = JSON.parse(await fs.readFile(path.join(root, "benchmarks.json"), "utf8"));
const results = JSON.parse(await fs.readFile(path.join(root, "results.json"), "utf8"));
const errors = [];
const repositories = new Map();

if (results.schemaVersion !== 1) errors.push("schemaVersion must be 1");
if (results.engine?.package !== manifest.name || results.engine?.version !== manifest.version) {
  errors.push("engine must identify a tokendiet-ai release");
}
if (typeof results.engine?.node !== "string" || !/^v\d+\./.test(results.engine.node)) errors.push("engine.node must identify Node.js");
if (typeof results.generatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(results.generatedAt)
  || !Number.isFinite(Date.parse(results.generatedAt))) errors.push("generatedAt must be an ISO UTC date");
if (!Array.isArray(results.entries)) errors.push("entries must be an array");
for (const benchmark of benchmarks) {
  if (!/^[^/]+\/[^/]+$/.test(benchmark.repository)) errors.push(`invalid repository: ${benchmark.repository}`);
  if (!/^[0-9a-f]{40}$/.test(benchmark.commit)) errors.push(`invalid commit: ${benchmark.repository}`);
  if (repositories.has(benchmark.repository)) errors.push(`duplicate repository: ${benchmark.repository}`);
  repositories.set(benchmark.repository, benchmark);
  if (!Array.isArray(benchmark.requiredFiles) || !benchmark.requiredFiles.length) errors.push(`missing required files: ${benchmark.repository}`);
  if (!benchmark.requiredAnchors || benchmark.requiredFiles.some((file) => !Array.isArray(benchmark.requiredAnchors[file]) || !benchmark.requiredAnchors[file].length)) {
    errors.push(`missing required anchors: ${benchmark.repository}`);
  }
}
if (Array.isArray(results.entries) && results.entries.length !== benchmarks.length) {
  errors.push(`expected ${benchmarks.length} results, found ${results.entries.length}`);
}
const resultRepositories = new Set();
for (const entry of results.entries ?? []) {
  const definition = repositories.get(entry.repository);
  if (!definition) errors.push(`result has no benchmark definition: ${entry.repository}`);
  if (resultRepositories.has(entry.repository)) errors.push(`duplicate result: ${entry.repository}`);
  resultRepositories.add(entry.repository);
  if (definition && entry.commit !== definition.commit) errors.push(`commit mismatch: ${entry.repository}`);
  if (definition && entry.task !== definition.task) errors.push(`task mismatch: ${entry.repository}`);
  if (definition && entry.language !== definition.language) errors.push(`language mismatch: ${entry.repository}`);
  if (definition && entry.budget !== definition.budget) errors.push(`budget mismatch: ${entry.repository}`);
  if (!Number.isFinite(entry.baselineTokens) || entry.baselineTokens <= 0) errors.push(`invalid baseline: ${entry.repository}`);
  if (!Number.isFinite(entry.selectedTokens) || entry.selectedTokens <= 0) errors.push(`invalid selection: ${entry.repository}`);
  if (!Number.isFinite(entry.reductionPercent) || entry.reductionPercent < 0 || entry.reductionPercent > 100) errors.push(`invalid reduction: ${entry.repository}`);
  if (entry.selectedTokens > entry.budget) errors.push(`budget exceeded: ${entry.repository}`);
  if (!Array.isArray(entry.selectedFiles) || !entry.selectedFiles.length) errors.push(`selectedFiles missing: ${entry.repository}`);
  const selected = new Set(entry.selectedFiles ?? []);
  if (selected.size !== (entry.selectedFiles ?? []).length) errors.push(`duplicate selected file: ${entry.repository}`);
  const recall = definition
    ? definition.requiredFiles.filter((file) => selected.has(file)).length / definition.requiredFiles.length
    : 0;
  if (recall < 1 || entry.requiredFileRecall !== recall) errors.push(`required-file recall regression: ${entry.repository}`);
  if (entry.requiredAnchorRecall !== 1) errors.push(`required-anchor recall regression: ${entry.repository}`);
  const expected = Number((100 - entry.selectedTokens / entry.baselineTokens * 100).toFixed(1));
  if (Math.abs(expected - entry.reductionPercent) > 0.05) errors.push(`incorrect reduction: ${entry.repository}`);
}

if (errors.length) {
  console.error(errors.map((error) => `- ${error}`).join("\n"));
  process.exitCode = 1;
} else {
  console.log(`Validated ${benchmarks.length} definitions and ${results.entries.length} results.`);
}
