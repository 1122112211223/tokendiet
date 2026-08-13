#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildContext } from "./core.js";
import { buildTraceReport, recordRead } from "./tracker.js";

type HookInput = Record<string, unknown>;
const exec = promisify(execFile);

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let value = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => { value += chunk; });
    process.stdin.on("end", () => resolve(value));
    process.stdin.on("error", () => resolve(""));
  });
}

function stringField(input: HookInput, ...names: string[]): string {
  for (const name of names) if (typeof input[name] === "string") return input[name] as string;
  return "";
}

function eventName(input: HookInput): string {
  const fromInput = stringField(input, "hook_event_name", "hookEventName", "event");
  const fromArgument = process.argv[2] || "";
  const raw = fromInput || fromArgument;
  const normalized = raw.toLowerCase().replace(/[^a-z]/g, "");
  if (normalized === "sessionstart") return "SessionStart";
  if (normalized === "userpromptsubmit") return "UserPromptSubmit";
  if (normalized === "posttooluse") return "PostToolUse";
  return raw;
}

async function projectRoot(input: HookInput): Promise<string> {
  const root = process.env.CLAUDE_PROJECT_DIR
    || process.env.TOKENDIET_PROJECT_ROOT
    || stringField(input, "cwd", "project_dir", "projectRoot")
    || process.cwd();
  const candidate = path.resolve(root);
  try {
    const { stdout } = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: candidate, timeout: 3000 });
    return path.resolve(stdout.trim());
  } catch { return candidate; }
}

function agentName(input: HookInput): "codex" | "claude" | "unknown" {
  if (process.env.CLAUDE_PROJECT_DIR || stringField(input, "model").toLowerCase().includes("claude")) return "claude";
  if (input.turn_id || input.thread_id || stringField(input, "client_name").toLowerCase().includes("codex")) return "codex";
  return "unknown";
}

function sessionName(input: HookInput): string {
  return stringField(input, "session_id", "thread_id", "conversation_id") || "default";
}

function contextOutput(event: string, additionalContext: string): void {
  if (!additionalContext.trim()) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext }
  }));
}

function promptBudget(): number {
  const configured = Number(process.env.TOKENDIET_HOOK_BUDGET || 1200);
  return Number.isFinite(configured) ? Math.max(300, Math.min(4000, Math.trunc(configured))) : 1200;
}

function promptContext(result: Awaited<ReturnType<typeof buildContext>>): string {
  const intro = [
    `TokenDiet selected ${result.selected.length}/${result.scannedFiles} files for this task (${result.selectedTokens}/${result.scannedTokens} estimated tokens).`,
    "Use these ranked excerpts first. Read additional files only when a concrete missing dependency requires them."
  ];
  const sections = result.selected.flatMap((file) => [
    `\n[TokenDiet: ${file.path} | ${file.reasons.slice(0, 4).join(", ") || "compact context"}]`,
    file.content
  ]);
  const value = [...intro, ...sections].join("\n");
  const maximum = 9000;
  return value.length <= maximum ? value : `${value.slice(0, maximum)}\n[TokenDiet context truncated]`;
}

async function sessionStart(input: HookInput, root: string): Promise<void> {
  let trace = "";
  try {
    const report = await buildTraceReport(root, sessionName(input));
    if (report.duplicateReads) {
      trace = ` This session trace currently contains ${report.duplicateReads} duplicate reads (~${report.estimatedWastedTokens} avoidable tokens).`;
    }
  } catch { /* optional telemetry */ }
  contextOutput("SessionStart",
    `TokenDiet is active. Before broad repository exploration, use its injected task context or the context_scan MCP tool; prefer targeted reads and reuse files already in context.${trace}`
  );
}

async function userPromptSubmit(input: HookInput, root: string): Promise<void> {
  const prompt = stringField(input, "prompt", "user_prompt", "message").trim();
  if (!prompt) return;
  const result = await buildContext(root, prompt.slice(0, 8000), promptBudget());
  if (!result.selected.length) return;
  contextOutput("UserPromptSubmit", promptContext(result));
}

function objectField(input: HookInput, name: string): Record<string, unknown> {
  const value = input[name];
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function candidatePaths(toolInput: Record<string, unknown>): string[] {
  const output: string[] = [];
  for (const key of ["file_path", "filePath", "path", "filename", "file", "notebook_path"]) {
    if (typeof toolInput[key] === "string") output.push(toolInput[key] as string);
  }
  for (const key of ["paths", "files"]) {
    if (Array.isArray(toolInput[key])) {
      output.push(...(toolInput[key] as unknown[]).filter((item): item is string => typeof item === "string"));
    }
  }
  return output;
}

function commandCandidates(command: string): string[] {
  if (!/(^|[|;&]\s*)(cat|sed|head|tail|less|more|nl|awk|grep|rg)\b/i.test(command)) return [];
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  return tokens.map((token) => token.replace(/^["']|["']$/g, "").replace(/[;,]$/, ""))
    .filter((token) => token.length > 0 && !token.startsWith("-") && !/[|;&><]/.test(token));
}

function safeWorkingDirectory(root: string, candidate: string): string {
  if (!candidate) return root;
  const resolved = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(root, candidate);
  const relative = path.relative(root, resolved);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? root : resolved;
}

async function existingProjectFiles(root: string, workingDirectory: string, values: string[]): Promise<string[]> {
  const output = new Set<string>();
  for (const value of values) {
    if (!value || value.includes("\n") || value.includes("\u0000")) continue;
    const clean = value.replace(/^file:\/\//, "");
    const absolute = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(workingDirectory, clean);
    const relative = path.relative(root, absolute);
    if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    try {
      if ((await fs.stat(absolute)).isFile()) output.add(absolute);
    } catch { /* not a concrete file path */ }
  }
  return [...output];
}

async function postToolUse(input: HookInput, root: string): Promise<void> {
  const toolName = stringField(input, "tool_name", "toolName", "name");
  const toolInput = objectField(input, "tool_input");
  const alternateInput = Object.keys(toolInput).length ? toolInput : objectField(input, "toolInput");
  const directRead = /(^|__)(read|read_file|read_text_file|open_file|get_file)(?:$|__)/i.test(toolName)
    || /^(Read|Grep|Glob|NotebookRead)$/i.test(toolName);
  const command = stringField(alternateInput as HookInput, "command", "cmd");
  const values = [
    ...(directRead ? candidatePaths(alternateInput) : []),
    ...commandCandidates(command)
  ];
  const workingDirectory = safeWorkingDirectory(root,
    stringField(alternateInput as HookInput, "workdir", "cwd") || stringField(input, "cwd")
  );
  const files = await existingProjectFiles(root, workingDirectory, values);
  const agent = agentName(input);
  const session = sessionName(input);
  for (const file of files) {
    try {
      await recordRead(root, { agent, session, path: file, source: toolName || "unknown" });
    } catch { /* tracing must never disrupt the agent */ }
  }
}

async function main(): Promise<void> {
  const raw = await readStdin();
  if (!raw.trim()) return;
  let input: HookInput;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    input = parsed as HookInput;
  } catch { return; }

  const event = eventName(input);
  const root = await projectRoot(input);
  try {
    if (event === "SessionStart") await sessionStart(input, root);
    else if (event === "UserPromptSubmit") await userPromptSubmit(input, root);
    else if (event === "PostToolUse") await postToolUse(input, root);
  } catch { /* hooks fail open and stay silent */ }
}

void main();
