import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { buildContext } from "../dist/core.js";

const exec = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await fs.readFile(path.join(projectRoot, "package.json"), "utf8"));
const definitions = JSON.parse(await fs.readFile(path.join(projectRoot, "leaderboard", "benchmarks.json"), "utf8"));
const entries = [];

if (!Array.isArray(definitions) || !definitions.length) throw new Error("benchmarks.json must contain a non-empty array");
for (const definition of definitions) {
  if (!definition || typeof definition !== "object") throw new Error("Benchmark definitions must be objects");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(definition.repository)) {
    throw new Error(`Invalid GitHub repository slug: ${String(definition.repository)}`);
  }
  if (!/^[0-9a-f]{40}$/.test(definition.commit)) throw new Error(`Invalid commit for ${definition.repository}`);
  if (definition.url !== `https://github.com/${definition.repository}.git`) {
    throw new Error(`Repository URL must match its GitHub slug: ${definition.repository}`);
  }
  if (typeof definition.task !== "string" || !definition.task.trim()) throw new Error(`Missing task: ${definition.repository}`);
  if (!Number.isInteger(definition.budget) || definition.budget < 100 || definition.budget > 32000) {
    throw new Error(`Invalid budget: ${definition.repository}`);
  }
  if (!Array.isArray(definition.requiredFiles) || !definition.requiredFiles.length
    || definition.requiredFiles.some((file) => typeof file !== "string" || path.isAbsolute(file) || file.includes("..") || file.includes("\\"))) {
    throw new Error(`Invalid required files: ${definition.repository}`);
  }
  if (!definition.requiredAnchors || typeof definition.requiredAnchors !== "object"
    || definition.requiredFiles.some((file) => !Array.isArray(definition.requiredAnchors[file])
      || !definition.requiredAnchors[file].length
      || definition.requiredAnchors[file].some((anchor) => typeof anchor !== "string" || !anchor || anchor.length > 200))) {
    throw new Error(`Invalid required anchors: ${definition.repository}`);
  }
}
const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-real-"));

try {
  for (const [index, definition] of definitions.entries()) {
    const target = path.join(fixtureRoot, `repo-${index + 1}`);
    await fs.mkdir(target, { recursive: true });
    const gitOptions = { cwd: target, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 };
    await exec("git", ["init", "-q"], gitOptions);
    await exec("git", ["config", "core.autocrlf", "false"], gitOptions);
    await exec("git", ["config", "core.eol", "lf"], gitOptions);
    await exec("git", ["remote", "add", "origin", `https://github.com/${definition.repository}.git`], gitOptions);
    await exec("git", ["fetch", "--depth", "1", "origin", definition.commit], gitOptions);
    await exec("git", ["checkout", "-q", "FETCH_HEAD"], gitOptions);
    const result = await buildContext(target, definition.task, definition.budget, { cache: false });
    const selectedFiles = result.selected.map((file) => file.path);
    const selectedContent = new Map(result.selected.map((file) => [file.path, file.content]));
    const fileRetrievalRecall = definition.requiredFiles.filter((file) => selectedFiles.includes(file)).length / definition.requiredFiles.length;
    const anchors = Object.entries(definition.requiredAnchors).flatMap(([file, values]) => values.map((anchor) => ({ file, anchor })));
    const anchorRetrievalRecall = anchors.filter(({ file, anchor }) => selectedContent.get(file)?.includes(anchor)).length / anchors.length;
    entries.push({
      repository: definition.repository, commit: definition.commit, language: definition.language,
      task: definition.task, budget: definition.budget, baselineTokens: result.scannedTokens,
      selectedTokens: result.selectedTokens,
      reductionPercent: Number((100 - result.selectedTokens / result.scannedTokens * 100).toFixed(1)),
      requiredFileRecall: fileRetrievalRecall, requiredAnchorRecall: anchorRetrievalRecall, selectedFiles
    });
  }
} finally {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
}

entries.sort((a, b) => b.requiredFileRecall - a.requiredFileRecall || b.reductionPercent - a.reductionPercent);
const output = {
  schemaVersion: 1, generatedAt: new Date().toISOString(),
  engine: { package: manifest.name, version: manifest.version, node: process.version },
  tokenEstimator: "tokendiet-model-independent-v1", entries
};
const resultFile = path.join(projectRoot, "leaderboard", "results.json");
if (process.argv.includes("--check")) {
  const committed = JSON.parse(await fs.readFile(resultFile, "utf8"));
  const comparable = (value) => JSON.stringify({
    schemaVersion: value.schemaVersion,
    engine: { package: value.engine?.package, version: value.engine?.version },
    tokenEstimator: value.tokenEstimator,
    entries: value.entries
  });
  if (comparable(committed) !== comparable(output)) {
    console.error("Committed leaderboard/results.json does not match the current engine and definitions. Run npm run benchmark:real.");
    process.exitCode = 1;
  } else {
    console.log(`Verified ${entries.length} committed real-repository benchmark results.`);
  }
} else {
  await fs.writeFile(resultFile, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify(output, null, 2));
}

if (entries.some((entry) => entry.requiredFileRecall < 1 || entry.requiredAnchorRecall < 1)) {
  console.error("A real-repository benchmark dropped at least one required file or source anchor.");
  process.exitCode = 1;
}
