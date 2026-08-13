#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { buildContext, renderMarkdown } from "./core.js";
import { indexRepository } from "./indexer.js";
import { installIntegrations, type AgentTarget } from "./integrate.js";
import { buildTraceReport, recordRead } from "./tracker.js";

const HELP = `TokenDiet - make coding agents read less and understand more.

Usage:
  tokendiet --version
  tokendiet scan [path] --task <text> [--budget 8000] [--json]
  tokendiet pack [path] --task <text> [--budget 8000] [--output context.md]
  tokendiet init [path]
  tokendiet integrate [path] [--agents codex|claude|all]
  tokendiet index [path] [--force] [--json]
  tokendiet stats [path] [--json]
  tokendiet trace [path] [--session <id>] [--json]
  tokendiet trace-record [path] --file <path> [--session <id>] [--agent codex]
  tokendiet doctor [path] [--json]

Commands:
  scan  Rank relevant files and report estimated token savings
  pack  Write a budgeted, portable Markdown context pack
  init  Create .tokendietignore and agent usage instructions
  integrate Install project-scoped Codex/Claude hooks and MCP configuration
  index Build or update the incremental repository index
  stats Show index health and duplicate-read waste
  trace Find files read repeatedly during an agent session
  doctor Check the local TokenDiet integration`;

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

function rootArgument(args: string[]): string {
  return args[1]?.startsWith("-") || !args[1] ? "." : args[1];
}

async function doctor(rootInput: string): Promise<Record<string, unknown>> {
  const root = path.resolve(rootInput);
  const checks = await Promise.all([
    ["codexHooks", ".codex/hooks.json"], ["codexMcp", ".codex/config.toml"],
    ["claudeHooks", ".claude/settings.json"], ["claudeMcp", ".mcp.json"]
  ].map(async ([name, relative]) => {
    try { await fs.access(path.join(root, relative)); return [name, true] as const; }
    catch { return [name, false] as const; }
  }));
  const index = await indexRepository(root);
  return {
    root, node: process.version, indexFiles: index.files.length,
    incrementalReuse: index.stats.reused, integrations: Object.fromEntries(checks),
    healthy: index.files.length > 0
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === "--help" || command === "-h") { console.log(HELP); return; }
  if (command === "--version" || command === "-v") {
    const manifest = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    if (typeof manifest.version !== "string") throw new Error("Package version is unavailable");
    console.log(manifest.version);
    return;
  }
  const root = rootArgument(args);
  if (command === "init") { await init(root); return; }
  if (command === "integrate") {
    const target = option(args, "--agents") ?? "all";
    if (!["codex", "claude", "all"].includes(target)) throw new Error("--agents must be codex, claude, or all");
    const result = await installIntegrations(root, target as AgentTarget);
    console.log(`Installed ${result.target} integrations in ${result.root} (${result.mode} package runner).`);
    for (const file of result.files) console.log(`  ${file}`);
    return;
  }
  if (command === "index") {
    const index = await indexRepository(root, { force: args.includes("--force") });
    if (args.includes("--json")) console.log(JSON.stringify(index, null, 2));
    else console.log(`Indexed ${index.files.length} files in ${index.stats.durationMs}ms (${index.stats.indexed} changed, ${index.stats.reused} reused).`);
    return;
  }
  if (command === "trace") {
    const report = await buildTraceReport(root, option(args, "--session"));
    if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`Repeated reads: ${report.duplicateReads} | Estimated avoidable context: ${report.estimatedWastedTokens.toLocaleString()} tokens`);
      for (const item of report.duplicates.slice(0, 20)) console.log(`${String(item.wastedTokens).padStart(8)}  ${item.path}  ${item.reads} reads (${item.session})`);
    }
    return;
  }
  if (command === "trace-record") {
    const file = option(args, "--file");
    if (!file) throw new Error("--file is required");
    const agentOption = option(args, "--agent") ?? "cli";
    const agent = ["codex", "claude", "mcp", "cli"].includes(agentOption) ? agentOption as "codex" | "claude" | "mcp" | "cli" : "unknown";
    const event = await recordRead(root, { path: file, session: option(args, "--session") ?? "default", agent });
    console.log(JSON.stringify(event));
    return;
  }
  if (command === "stats") {
    const [index, trace] = await Promise.all([indexRepository(root), buildTraceReport(root)]);
    const stats = { root: path.resolve(root), index: index.stats, indexedFiles: index.files.length, indexedTokens: index.files.reduce((sum, file) => sum + file.tokens, 0), trace };
    if (args.includes("--json")) console.log(JSON.stringify(stats, null, 2));
    else console.log(`Index: ${stats.indexedFiles} files / ${stats.indexedTokens.toLocaleString()} tokens | Reused: ${index.stats.reused} | Duplicate-read waste: ${trace.estimatedWastedTokens.toLocaleString()} tokens`);
    return;
  }
  if (command === "doctor") {
    const result = await doctor(root);
    if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
    else console.log(Object.entries(result).map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`).join("\n"));
    return;
  }
  if (command !== "scan" && command !== "pack") throw new Error(`Unknown command: ${command}`);
  const task = option(args, "--task");
  if (!task) throw new Error("--task is required");
  const budget = Number(option(args, "--budget") ?? 8000);
  if (!Number.isFinite(budget) || budget < 100) throw new Error("--budget must be at least 100");
  const result = await buildContext(root, task, budget, { cache: !args.includes("--no-cache"), forceIndex: args.includes("--force-index") });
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
  console.log(`Index: ${result.indexStats.indexed} changed, ${result.indexStats.reused} reused in ${result.indexStats.durationMs}ms\n`);
  for (const file of result.selected) console.log(`${String(file.tokens).padStart(7)}  ${file.path}  ${file.reasons.slice(0, 4).join(", ")}`);
}

main().catch((error: Error) => { console.error(`tokendiet: ${error.message}`); process.exitCode = 1; });
