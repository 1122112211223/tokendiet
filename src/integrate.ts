import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export type AgentTarget = "codex" | "claude" | "all";

export interface IntegrationResult {
  root: string;
  target: AgentTarget;
  mode: "local" | "portable";
  files: string[];
}

interface PlannedWrite {
  file: string;
  relative: string;
  previous?: string;
  content: string;
}

interface RunnerCommands {
  codexHook: string;
  claudeHook: Record<string, unknown>;
  codexMcp: { command: string; args: string[] };
  claudeMcp: { command: string; args: string[] };
}

const PACKAGE_NAME = "tokendiet-ai";
const TOML_BEGIN = "# BEGIN TOKENDIET MANAGED BLOCK";
const TOML_END = "# END TOKENDIET MANAGED BLOCK";
let temporaryCounter = 0;

async function packageVersion(): Promise<string> {
  const packageFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const manifest = JSON.parse(await fs.readFile(packageFile, "utf8")) as { name?: unknown; version?: unknown };
  if (manifest.name !== PACKAGE_NAME || typeof manifest.version !== "string" || !manifest.version) {
    throw new Error(`Cannot determine ${PACKAGE_NAME} package version`);
  }
  return manifest.version;
}

async function assertSafeTarget(root: string, relative: string): Promise<string> {
  const target = path.join(root, relative);
  const lexical = path.relative(root, target);
  if (lexical === ".." || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) {
    throw new Error(`Integration target escapes the project: ${relative}`);
  }
  let current = root;
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${path.relative(root, current)}`);
      if (index < parts.length - 1 && !stat.isDirectory()) {
        throw new Error(`Integration parent is not a directory: ${path.relative(root, current)}`);
      }
      if (index === parts.length - 1 && stat.isDirectory()) {
        throw new Error(`Integration file path is a directory: ${relative}`);
      }
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") break;
      throw error;
    }
  }
  return target;
}

async function optionalText(root: string, relative: string): Promise<{ file: string; previous?: string }> {
  const file = await assertSafeTarget(root, relative);
  try { return { file, previous: await fs.readFile(file, "utf8") }; }
  catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return { file };
    throw error;
  }
}

function parseJson(previous: string | undefined, file: string): Record<string, unknown> {
  if (previous === undefined) return {};
  try {
    const parsed = JSON.parse(previous) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("must contain a JSON object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Cannot safely update ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function objectProperty(config: Record<string, unknown>, key: string, file: string): Record<string, unknown> {
  const value = config[key];
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Cannot safely update ${file}: ${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

function isTokenDietHookGroup(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const group = item as Record<string, unknown>;
  const handlers = Array.isArray(group.hooks) ? group.hooks : [];
  return handlers.some((handler) => {
    if (!handler || typeof handler !== "object") return false;
    const value = handler as Record<string, unknown>;
    const command = typeof value.command === "string" ? value.command.toLowerCase() : "";
    const args = Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === "string").join("/").toLowerCase() : "";
    return /(^|\s)tokendiet-hook(?:\s|$)/.test(command)
      || /node_modules[\\/]tokendiet-ai[\\/]dist[\\/]hook\.js/.test(command)
      || /node_modules[\\/]tokendiet-ai[\\/]dist[\\/]hook\.js/.test(args)
      || ((value.statusMessage === "Starting TokenDiet" || value.statusMessage === "Selecting task context")
        && /[\\/]dist[\\/]hook\.js/.test(command));
  });
}

function mergeHook(
  config: Record<string, unknown>,
  file: string,
  event: string,
  definition: Record<string, unknown>
): void {
  const hooks = objectProperty(config, "hooks", file);
  const current = hooks[event];
  if (current !== undefined && !Array.isArray(current)) {
    throw new Error(`Cannot safely update ${file}: hooks.${event} must be an array`);
  }
  hooks[event] = [...(current as unknown[] | undefined ?? []).filter((item) => !isTokenDietHookGroup(item)), definition];
  config.hooks = hooks;
}

function managedToml(source: string, block: string, file: string): string {
  const starts = [...source.matchAll(/^# BEGIN TOKENDIET MANAGED BLOCK[ \t]*\r?$/gm)];
  const ends = [...source.matchAll(/^# END TOKENDIET MANAGED BLOCK[ \t]*\r?$/gm)];
  if (starts.length > 1 || ends.length > 1) throw new Error(`Cannot safely update ${file}: multiple TokenDiet managed blocks`);
  const start = starts[0]?.index ?? -1;
  const end = ends[0]?.index ?? -1;
  if ((start < 0) !== (end < 0) || (start >= 0 && end < start)) {
    throw new Error(`Cannot safely update ${file}: incomplete TokenDiet managed block`);
  }
  if (start >= 0) {
    const after = end + TOML_END.length;
    return `${source.slice(0, start)}${block}${source.slice(after)}`;
  }
  if (/^\s*\[[^\]\n]*\bmcp_servers\b[^\]\n]*\btokendiet\b[^\]\n]*\]/m.test(source)
    || /^\s*["']?mcp_servers["']?\s*\.\s*(?:tokendiet|"tokendiet"|'tokendiet')\s*=/m.test(source)
    || /^\s*["']?mcp_servers["']?\s*=\s*\{[^\n}]*\btokendiet\b/m.test(source)) {
    throw new Error(`Cannot safely update ${file}: an unmanaged TokenDiet MCP table already exists`);
  }
  const separator = source.length === 0 ? "" : source.endsWith("\n") ? "\n" : "\n\n";
  return `${source}${separator}${block}\n`;
}

function runners(local: boolean, version: string): RunnerCommands {
  if (local) {
    const hook = "node_modules/tokendiet-ai/dist/hook.js";
    return {
      codexHook: `node \"$(git rev-parse --show-toplevel)/${hook}\"`,
      claudeHook: { command: "node", args: [`\${CLAUDE_PROJECT_DIR}/${hook}`] },
      // Codex project config has no portable project-root placeholder for an
      // MCP executable. Keep this runner pinned and let the server find Git root.
      codexMcp: { command: "npx", args: ["--yes", "--package", `${PACKAGE_NAME}@${version}`, "tokendiet-mcp"] },
      claudeMcp: { command: "node", args: [`\${CLAUDE_PROJECT_DIR:-.}/${hook.replace("hook.js", "mcp.js")}`] }
    };
  }
  const prefix = `npx --yes --package ${PACKAGE_NAME}@${version}`;
  return {
    codexHook: `${prefix} tokendiet-hook`,
    claudeHook: { command: `${prefix} tokendiet-hook` },
    codexMcp: { command: "npx", args: ["--yes", "--package", `${PACKAGE_NAME}@${version}`, "tokendiet-mcp"] },
    claudeMcp: { command: "npx", args: ["--yes", "--package", `${PACKAGE_NAME}@${version}`, "tokendiet-mcp"] }
  };
}

async function localPackageReady(packageRoot: string): Promise<boolean> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    if (manifest.name !== PACKAGE_NAME || typeof manifest.version !== "string") return false;
    const [hook, mcp] = await Promise.all([
      fs.stat(path.join(packageRoot, "dist", "hook.js")),
      fs.stat(path.join(packageRoot, "dist", "mcp.js"))
    ]);
    return hook.isFile() && mcp.isFile();
  } catch { return false; }
}

function managedMcpServer(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const server = value as Record<string, unknown>;
  const command = typeof server.command === "string" ? server.command.toLowerCase() : "";
  const args = Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === "string").join(" ").toLowerCase() : "";
  return command === "npx" && /(^|\s)tokendiet-mcp(?:\s|$)/.test(args)
    || command === "node" && /node_modules[\\/]tokendiet-ai[\\/]dist[\\/]mcp\.js/.test(args);
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tokendiet-${process.pid}-${Date.now()}-${temporaryCounter++}.tmp`;
  try {
    await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function commitWrites(root: string, writes: PlannedWrite[]): Promise<void> {
  const completed: PlannedWrite[] = [];
  try {
    for (const write of writes) {
      await assertSafeTarget(root, write.relative);
      await atomicWrite(write.file, write.content);
      completed.push(write);
    }
  } catch (error) {
    for (const write of completed.reverse()) {
      try {
        if (write.previous === undefined) await fs.rm(write.file, { force: true });
        else await atomicWrite(write.file, write.previous);
      } catch { /* preserve the original failure */ }
    }
    throw error;
  }
}

export async function installIntegrations(rootInput: string, target: AgentTarget = "all"): Promise<IntegrationResult> {
  if (!["codex", "claude", "all"].includes(target)) throw new Error(`Unsupported integration target: ${target}`);
  const root = await fs.realpath(path.resolve(rootInput));
  if (!(await fs.stat(root)).isDirectory()) throw new Error(`Integration target is not a directory: ${root}`);
  const version = await packageVersion();
  const packageRoot = path.join(root, "node_modules", PACKAGE_NAME);
  const local = await localPackageReady(packageRoot);
  const command = runners(local, version);
  const writes: PlannedWrite[] = [];
  const ignoreSource = await optionalText(root, ".gitignore");
  if (!/(^|\n)\.tokendiet\/(?:\r?\n|$)/.test(ignoreSource.previous ?? "")) {
    const prefix = ignoreSource.previous && !ignoreSource.previous.endsWith("\n") ? "\n" : "";
    writes.push({ ...ignoreSource, relative: ".gitignore", content: `${ignoreSource.previous ?? ""}${prefix}.tokendiet/\n` });
  }

  if (target === "codex" || target === "all") {
    const hookSource = await optionalText(root, ".codex/hooks.json");
    const hooks = parseJson(hookSource.previous, hookSource.file);
    const handler = (timeout: number, extra: Record<string, unknown> = {}) => ({
      type: "command", command: command.codexHook, timeout, ...extra
    });
    mergeHook(hooks, hookSource.file, "SessionStart", {
      matcher: "startup|resume|clear|compact",
      hooks: [handler(10, { statusMessage: "Starting TokenDiet", additionalContextLimit: 2500 })]
    });
    mergeHook(hooks, hookSource.file, "UserPromptSubmit", {
      hooks: [handler(20, { statusMessage: "Selecting task context", additionalContextLimit: 3000 })]
    });
    mergeHook(hooks, hookSource.file, "PostToolUse", {
      matcher: "^(Bash|Read|Grep|Glob|NotebookRead|mcp__.*__(read|open|get).*)$",
      hooks: [handler(10, { async: true })]
    });
    writes.push({ ...hookSource, relative: ".codex/hooks.json", content: `${JSON.stringify(hooks, null, 2)}\n` });

    const configSource = await optionalText(root, ".codex/config.toml");
    const args = command.codexMcp.args.map((value) => JSON.stringify(value)).join(", ");
    const block = [
      TOML_BEGIN,
      "[mcp_servers.tokendiet]",
      `command = ${JSON.stringify(command.codexMcp.command)}`,
      `args = [${args}]`,
      "startup_timeout_sec = 20",
      "tool_timeout_sec = 90",
      "enabled = true",
      TOML_END
    ].join("\n");
    writes.push({
      ...configSource,
      relative: ".codex/config.toml",
      content: managedToml(configSource.previous ?? "", block, configSource.file)
    });
  }

  if (target === "claude" || target === "all") {
    const hookSource = await optionalText(root, ".claude/settings.json");
    const hooks = parseJson(hookSource.previous, hookSource.file);
    const handler = (timeout: number, extra: Record<string, unknown> = {}) => ({
      type: "command", ...command.claudeHook, timeout, ...extra
    });
    mergeHook(hooks, hookSource.file, "SessionStart", {
      matcher: "startup|resume|clear|compact|fork", hooks: [handler(10)]
    });
    mergeHook(hooks, hookSource.file, "UserPromptSubmit", { hooks: [handler(20)] });
    mergeHook(hooks, hookSource.file, "PostToolUse", {
      matcher: "^(Bash|Read|Grep|Glob|NotebookRead|mcp__.*__(read|open|get).*)$",
      hooks: [handler(10, { async: true })]
    });
    writes.push({ ...hookSource, relative: ".claude/settings.json", content: `${JSON.stringify(hooks, null, 2)}\n` });

    const mcpSource = await optionalText(root, ".mcp.json");
    const mcp = parseJson(mcpSource.previous, mcpSource.file);
    const servers = objectProperty(mcp, "mcpServers", mcpSource.file);
    if (servers.tokendiet !== undefined && !managedMcpServer(servers.tokendiet)) {
      throw new Error(`Cannot safely update ${mcpSource.file}: mcpServers.tokendiet is not managed by TokenDiet`);
    }
    servers.tokendiet = { type: "stdio", command: command.claudeMcp.command, args: command.claudeMcp.args };
    mcp.mcpServers = servers;
    writes.push({ ...mcpSource, relative: ".mcp.json", content: `${JSON.stringify(mcp, null, 2)}\n` });
  }

  await commitWrites(root, writes);
  return { root, target, mode: local ? "local" : "portable", files: writes.map((write) => write.relative) };
}
