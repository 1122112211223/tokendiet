import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mcp = path.join(repository, "dist", "mcp.js");
const hook = path.join(repository, "dist", "hook.js");
const packageVersion = JSON.parse(await fs.readFile(path.join(repository, "package.json"), "utf8")).version;
const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "tokendiet-integration-"));

function run(file, input, extraEnv = {}) {
  const result = spawnSync(process.execPath, [file], {
    cwd: repository,
    input,
    encoding: "utf8",
    env: { ...process.env, TOKENDIET_PROJECT_ROOT: fixture, ...extraEnv },
    timeout: 20_000
  });
  assert.equal(result.status, 0, result.stderr || `process exited ${result.status}`);
  return result.stdout;
}

function hookInput(event, fields = {}) {
  return JSON.stringify({
    hook_event_name: event,
    cwd: fixture,
    session_id: "smoke-session",
    ...fields
  });
}

function rpc(id, method, params = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

try {
  await fs.mkdir(path.join(fixture, "src"), { recursive: true });
  await fs.writeFile(path.join(fixture, "README.md"), "# Fixture\nA tiny payment service.\n");
  await fs.writeFile(path.join(fixture, "src", "payment.ts"), [
    "export function retryPayment(attempt: number): boolean {",
    "  return attempt < 2;",
    "}",
    ""
  ].join("\n"));

  const sessionOutput = run(hook, hookInput("SessionStart"));
  const sessionJson = JSON.parse(sessionOutput);
  assert.equal(sessionJson.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(sessionJson.hookSpecificOutput.additionalContext, /TokenDiet is active/);

  const promptOutput = run(hook, hookInput("UserPromptSubmit", {
    prompt: "fix duplicate payment retry behavior",
    turn_id: "turn-1"
  }));
  const promptJson = JSON.parse(promptOutput);
  assert.equal(promptJson.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(promptJson.hookSpecificOutput.additionalContext, /src\/payment\.ts/);

  const readEvent = hookInput("PostToolUse", {
    tool_name: "Read",
    tool_input: { file_path: path.join(fixture, "src", "payment.ts") },
    tool_response: { success: true }
  });
  assert.equal(run(hook, readEvent), "");
  assert.equal(run(hook, readEvent), "");
  assert.equal(run(hook, "not-json"), "");

  const messages = [
    rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke", version: "1" }
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    rpc(2, "tools/list"),
    rpc(3, "tools/call", { name: "context_scan", arguments: { root: fixture, task: "payment retry", budget: 800 } }),
    rpc(4, "tools/call", { name: "context_pack", arguments: { root: fixture, task: "payment retry", budget: 800 } }),
    rpc(5, "tools/call", { name: "index_stats", arguments: { root: fixture, refresh: false } }),
    rpc(6, "tools/call", { name: "read_trace", arguments: { root: fixture, session: "smoke-session" } }),
    rpc(7, "tools/call", { name: "context_scan", arguments: { root: os.tmpdir(), task: "must stay scoped" } })
  ];
  const ndjsonOutput = run(mcp, `${messages.join("\n")}\n`);
  const responses = ndjsonOutput.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const byId = new Map(responses.map((message) => [message.id, message]));
  assert.equal(byId.get(1).result.protocolVersion, "2024-11-05");
  assert.equal(byId.get(1).result.serverInfo.version, packageVersion);
  assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name), [
    "context_scan", "context_pack", "index_stats", "read_trace"
  ]);
  assert.match(byId.get(3).result.content[0].text, /reductionPercent/);
  assert.match(byId.get(4).result.content[0].text, /TokenDiet context pack/);
  assert.match(byId.get(5).result.content[0].text, /estimatedTokens/);
  const trace = JSON.parse(byId.get(6).result.content[0].text);
  assert.equal(trace.duplicateReads, 1);
  assert.equal(trace.duplicates[0].path, "src/payment.ts");
  assert.equal(byId.get(7).result.isError, true);
  assert.match(byId.get(7).result.content[0].text, /inside the connected project/);

  const framedRequest = rpc(8, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "测试", version: "1" }
  });
  const framedOutput = run(mcp,
    `Content-Length: ${Buffer.byteLength(framedRequest, "utf8")}\r\n\r\n${framedRequest}`
  );
  const headerEnd = framedOutput.indexOf("\r\n\r\n");
  assert.ok(headerEnd > 0, "Content-Length response header missing");
  const header = framedOutput.slice(0, headerEnd);
  const declared = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1]);
  const body = framedOutput.slice(headerEnd + 4);
  assert.equal(Buffer.byteLength(body, "utf8"), declared);
  assert.equal(JSON.parse(body).result.protocolVersion, "2024-11-05");

  console.log("TokenDiet integration smoke test passed (hooks, NDJSON MCP, Content-Length MCP, and four tools)." );
} finally {
  await fs.rm(fixture, { recursive: true, force: true });
}
