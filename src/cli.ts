#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { buildContext, renderMarkdown } from "./core.js";

const HELP = `TokenDiet — make coding agents read less and understand more.

Usage:
  tokendiet scan [path] --task <text> [--budget 8000] [--json]
  tokendiet pack [path] --task <text> [--budget 8000] [--output context.md]
  tokendiet init [path]

Commands:
  scan  Rank relevant files and report estimated token savings
  pack  Write a budgeted, portable Markdown context pack
  init  Create .tokendietignore and agent usage instructions`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function init(rootInput: string): Promise<void> {
  const root = path.resolve(rootInput);
  const ignore = path.join(root, ".tokendietignore");
  const guide = path.join(root, "TOKENDIET.md");
  await fs.writeFile(ignore, "dist/\nbuild/\ncoverage/\n*.lock\n*.min.js\n", { flag: "wx" }).catch(() => undefined);
  await fs.writeFile(guide, `# TokenDiet\n\nBefore asking Codex or Claude Code to inspect the whole repository:\n\n\`\`\`bash\ntokendiet pack . --task \"describe the task\" --budget 8000\n\`\`\`\n\nAttach the generated context pack and let the agent request additional files only when needed.\n`, { flag: "wx" }).catch(() => undefined);
  console.log(`Initialized TokenDiet in ${root}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === "--help" || command === "-h") { console.log(HELP); return; }
  const root = args[1]?.startsWith("-") || !args[1] ? "." : args[1];
  if (command === "init") { await init(root); return; }
  if (command !== "scan" && command !== "pack") throw new Error(`Unknown command: ${command}`);
  const task = option(args, "--task");
  if (!task) throw new Error("--task is required");
  const budget = Number(option(args, "--budget") ?? 8000);
  if (!Number.isFinite(budget) || budget < 100) throw new Error("--budget must be at least 100");
  const result = await buildContext(root, task, budget);
  if (args.includes("--json")) {
    console.log(JSON.stringify({ ...result, selected: result.selected.map(({ content: _content, ...file }) => file) }, null, 2));
    return;
  }
  if (command === "pack") {
    const output = path.resolve(option(args, "--output") ?? "tokendiet-context.md");
    await fs.writeFile(output, renderMarkdown(result));
    console.log(`Wrote ${result.selected.length} files (${result.selectedTokens} tokens) to ${output}`);
    return;
  }
  const saving = result.scannedTokens ? 100 - result.selectedTokens / result.scannedTokens * 100 : 0;
  console.log(`\nContext: ${result.scannedTokens.toLocaleString()} → ${result.selectedTokens.toLocaleString()} estimated tokens`);
  console.log(`Reduction: ${saving.toFixed(1)}% | Files: ${result.selected.length}/${result.scannedFiles}\n`);
  console.log(`Skipped binary/generated: ${result.skippedBinary}\n`);
  for (const file of result.selected) console.log(`${String(file.tokens).padStart(7)}  ${file.path}  ${file.reasons.slice(0, 4).join(", ")}`);
}

main().catch((error: Error) => { console.error(`tokendiet: ${error.message}`); process.exitCode = 1; });
