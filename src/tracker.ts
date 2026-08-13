import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { estimateTokens } from "./core.js";

export interface ReadEvent {
  timestamp: string;
  session: string;
  agent: "codex" | "claude" | "mcp" | "cli" | "unknown";
  path: string;
  tokens: number;
  source?: string;
}

export interface DuplicateRead {
  session: string;
  path: string;
  reads: number;
  tokensPerRead: number;
  wastedTokens: number;
  agents: string[];
}

export interface TraceReport {
  events: number;
  sessions: number;
  uniqueFiles: number;
  duplicateReads: number;
  estimatedWastedTokens: number;
  duplicates: DuplicateRead[];
}

const STATE_DIRECTORY = ".tokendiet";
const TRACE_FILE = "reads.ndjson";
const MAX_TRACE_BYTES = 5 * 1024 * 1024;
const MAX_RECORDED_TOKENS = 10_000_000;

export function tracePath(rootInput: string): string {
  return path.join(path.resolve(rootInput), STATE_DIRECTORY, TRACE_FILE);
}

async function safeTraceFile(root: string, create: boolean): Promise<string> {
  const stateDirectory = path.join(root, STATE_DIRECTORY);
  try {
    const stat = await fs.lstat(stateDirectory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(".tokendiet must be a real directory inside the project");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    if (!create) return path.join(stateDirectory, TRACE_FILE);
    try {
      await fs.mkdir(stateDirectory, { mode: 0o700 });
    } catch (mkdirError) {
      // A prompt hook, MCP request, and CLI command may initialize the project
      // concurrently. EEXIST is safe only after revalidating the resulting path.
      if ((mkdirError as { code?: string }).code !== "EEXIST") throw mkdirError;
    }
    const stat = await fs.lstat(stateDirectory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(".tokendiet must be a real directory inside the project");
  }
  const output = path.join(stateDirectory, TRACE_FILE);
  try {
    if ((await fs.lstat(output)).isSymbolicLink()) throw new Error(".tokendiet/reads.ndjson must not be a symbolic link");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  return output;
}

async function appendNoFollow(file: string, content: string): Promise<void> {
  const handle = await fs.open(file, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(content, "utf8"); } finally { await handle.close(); }
}

async function readRecentNoFollow(file: string): Promise<string> {
  const handle = await fs.open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    const length = Math.min(stat.size, MAX_TRACE_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, stat.size - length);
    let content = buffer.toString("utf8");
    if (stat.size > length) {
      const newline = content.indexOf("\n");
      content = newline >= 0 ? content.slice(newline + 1) : "";
    }
    return content;
  } finally { await handle.close(); }
}

async function safeProjectFile(root: string, inputPath: string): Promise<{ absolute: string; relative: string }> {
  if (!inputPath || inputPath.includes("\u0000")) throw new Error("read path must be a file inside the project");
  const rootReal = await fs.realpath(root);
  const candidate = path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(rootReal, inputPath);
  const absolute = await fs.realpath(candidate);
  const relativeNative = path.relative(rootReal, absolute);
  if (relativeNative === "" || relativeNative === ".." || relativeNative.startsWith(`..${path.sep}`) || path.isAbsolute(relativeNative)) {
    throw new Error("read path must stay inside the project");
  }
  if (!(await fs.stat(absolute)).isFile()) throw new Error("read path must identify a file");
  return { absolute, relative: relativeNative.replaceAll(path.sep, "/") };
}

export async function recordRead(rootInput: string, input: Omit<ReadEvent, "timestamp" | "tokens" | "path"> & {
  path: string;
  tokens?: number;
}): Promise<ReadEvent> {
  const root = await fs.realpath(path.resolve(rootInput));
  const { absolute, relative } = await safeProjectFile(root, input.path);
  let tokens = input.tokens;
  if (tokens === undefined) {
    try { tokens = estimateTokens(await fs.readFile(absolute, "utf8")); }
    catch { tokens = 0; }
  }
  tokens = Number.isFinite(tokens) ? Math.min(MAX_RECORDED_TOKENS, Math.max(0, Math.trunc(tokens))) : 0;
  const session = (input.session || "default").slice(0, 256).replace(/[\u0000-\u001F\u007F]/g, "?");
  const source = input.source?.slice(0, 128).replace(/[\u0000-\u001F\u007F]/g, "?");
  const event: ReadEvent = {
    timestamp: new Date().toISOString(), session,
    agent: input.agent, path: relative.replace(/[\u0000-\u001F\u007F]/g, "?"), tokens, source
  };
  const output = await safeTraceFile(root, true);
  await appendNoFollow(output, `${JSON.stringify(event)}\n`);
  return event;
}

export async function loadTrace(rootInput: string): Promise<ReadEvent[]> {
  try {
    const root = await fs.realpath(path.resolve(rootInput));
    const content = await readRecentNoFollow(await safeTraceFile(root, false));
    return content.split(/\r?\n/).filter(Boolean).flatMap((line: string) => {
      try {
        const event = JSON.parse(line) as ReadEvent;
        const validAgent = ["codex", "claude", "mcp", "cli", "unknown"].includes(event.agent);
        return typeof event.timestamp === "string" && Number.isFinite(Date.parse(event.timestamp))
          && validAgent && typeof event.path === "string" && event.path.length > 0
          && typeof event.session === "string" && event.session.length > 0
          && Number.isFinite(event.tokens) && event.tokens >= 0 && event.tokens <= MAX_RECORDED_TOKENS
          ? [{ timestamp: event.timestamp, session: event.session, agent: event.agent,
            path: event.path, tokens: Math.trunc(event.tokens),
            source: typeof event.source === "string" ? event.source.slice(0, 128) : undefined }] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

export async function buildTraceReport(rootInput: string, session?: string): Promise<TraceReport> {
  const all = await loadTrace(rootInput);
  const events = session ? all.filter((event) => event.session === session) : all;
  const groups = new Map<string, ReadEvent[]>();
  for (const event of events) {
    const key = `${event.session}\u0000${event.path}`;
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  const duplicates: DuplicateRead[] = [];
  for (const reads of groups.values()) {
    if (reads.length < 2) continue;
    let tokensPerRead = 0;
    for (const event of reads) tokensPerRead = Math.max(tokensPerRead, event.tokens);
    duplicates.push({
      session: reads[0].session, path: reads[0].path, reads: reads.length,
      tokensPerRead, wastedTokens: tokensPerRead * (reads.length - 1),
      agents: [...new Set(reads.map((event) => event.agent))]
    });
  }
  duplicates.sort((a, b) => b.wastedTokens - a.wastedTokens || b.reads - a.reads);
  return {
    events: events.length, sessions: new Set(events.map((event) => event.session)).size,
    uniqueFiles: new Set(events.map((event) => event.path)).size,
    duplicateReads: duplicates.reduce((sum, entry) => sum + entry.reads - 1, 0),
    estimatedWastedTokens: duplicates.reduce((sum, entry) => sum + entry.wastedTokens, 0),
    duplicates
  };
}
