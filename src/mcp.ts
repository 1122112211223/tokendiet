#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildContext, renderMarkdown } from "./core.js";
import { INDEX_PATH, indexRepository } from "./indexer.js";
import { buildTraceReport } from "./tracker.js";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };
type RequestId = string | number | null;
type Frame = "ndjson" | "content-length";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: RequestId;
  method?: string;
  params?: JsonValue;
}

interface ParsedMessage {
  value?: JsonRpcRequest;
  frame: Frame;
  parseError?: string;
}

const PROTOCOL_VERSION = "2024-11-05";
const packageManifest = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
if (typeof packageManifest.version !== "string") throw new Error("Package version is unavailable");
const SERVER_VERSION = packageManifest.version;
const exec = promisify(execFile);

async function connectedProject(): Promise<string> {
  const configured = process.env.CLAUDE_PROJECT_DIR || process.env.TOKENDIET_PROJECT_ROOT;
  const candidate = path.resolve(configured || process.cwd());
  if (configured) return fs.realpath(candidate);
  try {
    const { stdout } = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: candidate, timeout: 3000 });
    return fs.realpath(path.resolve(stdout.trim()));
  } catch { return fs.realpath(candidate); }
}

const TOOLS: JsonObject[] = [
  {
    name: "context_scan",
    description: "Rank task-relevant repository files and estimate the context/token reduction without returning source contents.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Repository root. Defaults to the connected project." },
        task: { type: "string", description: "The concrete coding task to optimize context for." },
        budget: { type: "integer", minimum: 100, maximum: 100000, default: 8000 }
      },
      required: ["task"],
      additionalProperties: false
    }
  },
  {
    name: "context_pack",
    description: "Build a redacted Markdown context pack containing only task-relevant files or excerpts under a token budget.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Repository root. Defaults to the connected project." },
        task: { type: "string", description: "The concrete coding task to optimize context for." },
        budget: { type: "integer", minimum: 100, maximum: 32000, default: 8000 },
        maxCharacters: { type: "integer", minimum: 1000, maximum: 120000, default: 60000 }
      },
      required: ["task"],
      additionalProperties: false
    }
  },
  {
    name: "index_stats",
    description: "Inspect incremental repository-index coverage and reuse. Set refresh=true to persist the latest index.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Repository root. Defaults to the connected project." },
        refresh: { type: "boolean", default: false }
      },
      additionalProperties: false
    }
  },
  {
    name: "read_trace",
    description: "Report repeated file reads and estimated wasted context tokens recorded by TokenDiet hooks.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Repository root. Defaults to the connected project." },
        session: { type: "string", description: "Optional Codex or Claude Code session id." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 }
      },
      additionalProperties: false
    }
  }
];

function objectValue(value: JsonValue | undefined): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringValue(value: JsonValue | undefined, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function integerValue(value: JsonValue | undefined, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return Math.max(minimum, Math.min(maximum, value));
}

async function projectRoot(args: JsonObject): Promise<string> {
  const configured = stringValue(args.root);
  const lexicalProject = await connectedProject();
  const lexicalRoot = configured ? path.resolve(lexicalProject, configured) : lexicalProject;
  const [project, resolved] = await Promise.all([fs.realpath(lexicalProject), fs.realpath(lexicalRoot)]);
  const relative = path.relative(project, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`root must stay inside the connected project: ${project}`);
  }
  return resolved;
}

function toolText(value: unknown): JsonObject {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }] };
}

function toolError(error: unknown): JsonObject {
  const message = error instanceof Error ? error.message : "Unknown TokenDiet error";
  return { isError: true, content: [{ type: "text", text: `TokenDiet: ${message}` }] };
}

async function callTool(name: string, rawArguments: JsonValue | undefined): Promise<JsonObject> {
  const args = objectValue(rawArguments);
  try {
    if (name === "context_scan") {
      const task = stringValue(args.task).trim();
      if (!task) return toolError(new Error("task is required"));
      const budget = integerValue(args.budget, 8000, 100, 100000);
      const result = await buildContext(await projectRoot(args), task, budget);
      const reductionPercent = result.scannedTokens
        ? Number((100 - result.selectedTokens / result.scannedTokens * 100).toFixed(1))
        : 0;
      return toolText({
        root: result.root,
        task: result.task,
        budget: result.budget,
        scannedFiles: result.scannedFiles,
        scannedTokens: result.scannedTokens,
        selectedTokens: result.selectedTokens,
        reductionPercent,
        skippedBinary: result.skippedBinary,
        selected: result.selected.map(({ content: _content, ...candidate }) => candidate)
      });
    }

    if (name === "context_pack") {
      const task = stringValue(args.task).trim();
      if (!task) return toolError(new Error("task is required"));
      const budget = integerValue(args.budget, 8000, 100, 32000);
      const maxCharacters = integerValue(args.maxCharacters, 60000, 1000, 120000);
      const result = await buildContext(await projectRoot(args), task, budget);
      const markdown = renderMarkdown(result);
      const output = markdown.length <= maxCharacters
        ? markdown
        : `${markdown.slice(0, maxCharacters)}\n\n<!-- TokenDiet output truncated at ${maxCharacters} characters. Narrow the task or lower the budget. -->\n`;
      return toolText(output);
    }

    if (name === "index_stats") {
      const root = await projectRoot(args);
      const refresh = args.refresh === true;
      const index = await indexRepository(root, { write: refresh });
      const totalBytes = index.files.reduce((sum, file) => sum + file.bytes, 0);
      const estimatedTokens = index.files.reduce((sum, file) => sum + file.tokens, 0);
      return toolText({
        root: index.root,
        indexPath: path.join(index.root, INDEX_PATH),
        persisted: refresh,
        version: index.version,
        createdAt: index.createdAt,
        updatedAt: index.updatedAt,
        files: index.files.length,
        totalBytes,
        estimatedTokens,
        run: index.stats
      });
    }

    if (name === "read_trace") {
      const session = stringValue(args.session).trim() || undefined;
      const limit = integerValue(args.limit, 20, 1, 100);
      const report = await buildTraceReport(await projectRoot(args), session);
      return toolText({ ...report, duplicates: report.duplicates.slice(0, limit) });
    }

    return toolError(new Error(`unknown tool: ${name}`));
  } catch (error) {
    return toolError(error);
  }
}

function response(id: RequestId, result: JsonValue): JsonObject {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: RequestId, code: number, message: string): JsonObject {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function writeMessage(value: JsonObject, frame: Frame): void {
  const json = JSON.stringify(value);
  if (frame === "content-length") {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function utf8PrefixEnd(value: string, wantedBytes: number): number | undefined {
  if (wantedBytes === 0) return 0;
  let bytes = 0;
  let index = 0;
  while (index < value.length) {
    const codePoint = value.codePointAt(index);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    const nextBytes = bytes + Buffer.byteLength(character, "utf8");
    if (nextBytes > wantedBytes) return -1;
    bytes = nextBytes;
    index += character.length;
    if (bytes === wantedBytes) return index;
  }
  return undefined;
}

class StdioParser {
  private buffer = "";

  push(chunk: string): ParsedMessage[] {
    this.buffer += chunk;
    const messages: ParsedMessage[] = [];
    while (this.buffer.length) {
      if (this.buffer.startsWith("\r\n")) { this.buffer = this.buffer.slice(2); continue; }
      if (this.buffer.startsWith("\n")) { this.buffer = this.buffer.slice(1); continue; }

      if (/^Content-Length\s*:/i.test(this.buffer)) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) break;
        const headers = this.buffer.slice(0, headerEnd);
        const match = headers.match(/(?:^|\r\n)Content-Length\s*:\s*(\d+)\s*(?:\r\n|$)/i);
        if (!match) {
          messages.push({ frame: "content-length", parseError: "Invalid Content-Length header" });
          this.buffer = this.buffer.slice(headerEnd + 4);
          continue;
        }
        const bodyStart = headerEnd + 4;
        const contentLength = Number(match[1]);
        const bodyEndOffset = utf8PrefixEnd(this.buffer.slice(bodyStart), contentLength);
        if (bodyEndOffset === undefined) break;
        if (bodyEndOffset < 0) {
          messages.push({ frame: "content-length", parseError: "Content-Length splits a UTF-8 character" });
          this.buffer = "";
          break;
        }
        const body = this.buffer.slice(bodyStart, bodyStart + bodyEndOffset);
        this.buffer = this.buffer.slice(bodyStart + bodyEndOffset);
        try {
          messages.push({ frame: "content-length", value: JSON.parse(body) as JsonRpcRequest });
        } catch {
          messages.push({ frame: "content-length", parseError: "Parse error" });
        }
        continue;
      }

      const lineEnd = this.buffer.indexOf("\n");
      if (lineEnd < 0) break;
      const line = this.buffer.slice(0, lineEnd).replace(/\r$/, "").trim();
      this.buffer = this.buffer.slice(lineEnd + 1);
      if (!line) continue;
      try {
        messages.push({ frame: "ndjson", value: JSON.parse(line) as JsonRpcRequest });
      } catch {
        messages.push({ frame: "ndjson", parseError: "Parse error" });
      }
    }
    return messages;
  }
}

async function handleMessage(message: ParsedMessage): Promise<void> {
  if (message.parseError || !message.value) {
    writeMessage(errorResponse(null, -32700, message.parseError || "Parse error"), message.frame);
    return;
  }
  const request = message.value;
  const hasId = Object.prototype.hasOwnProperty.call(request, "id");
  const id = hasId ? request.id ?? null : null;
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    if (hasId) writeMessage(errorResponse(id, -32600, "Invalid Request"), message.frame);
    return;
  }

  if (request.method === "notifications/initialized" || request.method === "notifications/cancelled") return;

  if (request.method === "initialize") {
    if (!hasId) return;
    writeMessage(response(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "tokendiet", version: SERVER_VERSION },
      instructions: "Use context_scan before broad repository reads, context_pack for a compact task bundle, and read_trace to find repeated reads. Keep tasks concrete and budgets small."
    }), message.frame);
    return;
  }

  if (request.method === "ping") {
    if (hasId) writeMessage(response(id, {}), message.frame);
    return;
  }

  if (request.method === "tools/list") {
    if (hasId) writeMessage(response(id, { tools: TOOLS }), message.frame);
    return;
  }

  if (request.method === "tools/call") {
    if (!hasId) return;
    const params = objectValue(request.params);
    const name = stringValue(params.name);
    if (!name) {
      writeMessage(errorResponse(id, -32602, "tools/call requires params.name"), message.frame);
      return;
    }
    const result = await callTool(name, params.arguments);
    writeMessage(response(id, result), message.frame);
    return;
  }

  if (hasId) writeMessage(errorResponse(id, -32601, `Method not found: ${request.method}`), message.frame);
}

function main(): void {
  const parser = new StdioParser();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    for (const message of parser.push(chunk)) void handleMessage(message);
  });
}

main();
