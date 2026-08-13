import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installIntegrations } from "../dist/integrate.js";

const packageVersion = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const portablePackage = new RegExp(`tokendiet-ai@${packageVersion.replaceAll(".", "\\.")}`);

async function temporaryProject(prefix = "tokendiet-integrate-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("installs portable integrations idempotently without erasing existing config", async () => {
  const root = await temporaryProject();
  await fs.mkdir(path.join(root, ".codex"), { recursive: true });
  await fs.mkdir(path.join(root, ".claude"), { recursive: true });
  await fs.writeFile(path.join(root, ".codex", "config.toml"), "model = \"gpt-5\"\n\n[[custom.rules]]\nname = \"keep\"\n");
  await fs.writeFile(path.join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
  await fs.writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { existing: { command: "existing" } } }));

  const first = await installIntegrations(root);
  const second = await installIntegrations(root);
  assert.equal(first.mode, "portable");
  assert.equal(first.files.length, 5);
  assert.equal(second.files.length, 4);
  assert.match(await fs.readFile(path.join(root, ".gitignore"), "utf8"), /^\.tokendiet\/$/m);

  const toml = await fs.readFile(path.join(root, ".codex", "config.toml"), "utf8");
  assert.match(toml, /model = "gpt-5"/);
  assert.match(toml, /\[\[custom\.rules\]\]/);
  assert.equal(toml.match(/\[mcp_servers\.tokendiet\]/g)?.length, 1);
  assert.match(toml, portablePackage);

  const claude = JSON.parse(await fs.readFile(path.join(root, ".claude", "settings.json"), "utf8"));
  assert.deepEqual(claude.permissions.allow, ["Read"]);
  assert.equal(claude.hooks.UserPromptSubmit.length, 1);
  assert.equal(typeof claude.hooks.UserPromptSubmit[0].hooks[0].command, "string");
  assert.equal("args" in claude.hooks.UserPromptSubmit[0].hooks[0], false);
  const mcp = JSON.parse(await fs.readFile(path.join(root, ".mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers.existing.command, "existing");
  assert.match(mcp.mcpServers.tokendiet.args.join(" "), portablePackage);
  assert.doesNotMatch(toml, /\bcwd\s*=/);
  assert.doesNotMatch(toml, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("uses direct Node entry points when tokendiet-ai is a complete project dependency", async () => {
  const root = await temporaryProject("tokendiet-local-integrate-");
  const packageRoot = path.join(root, "node_modules", "tokendiet-ai");
  await fs.mkdir(path.join(packageRoot, "dist"), { recursive: true });
  await fs.writeFile(path.join(packageRoot, "package.json"), '{"name":"tokendiet-ai","version":"0.2.0"}');
  await fs.writeFile(path.join(packageRoot, "dist", "hook.js"), "// hook");
  await fs.writeFile(path.join(packageRoot, "dist", "mcp.js"), "// mcp");
  const result = await installIntegrations(root, "claude");
  assert.equal(result.mode, "local");
  const hooks = JSON.parse(await fs.readFile(path.join(root, ".claude", "settings.json"), "utf8"));
  assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].command, "node");
  assert.deepEqual(hooks.hooks.UserPromptSubmit[0].hooks[0].args, ["${CLAUDE_PROJECT_DIR}/node_modules/tokendiet-ai/dist/hook.js"]);
  const mcp = JSON.parse(await fs.readFile(path.join(root, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.tokendiet, {
    type: "stdio", command: "node", args: ["${CLAUDE_PROJECT_DIR:-.}/node_modules/tokendiet-ai/dist/mcp.js"]
  });
  const codex = await installIntegrations(root, "codex");
  assert.equal(codex.mode, "local");
  const codexHooks = JSON.parse(await fs.readFile(path.join(root, ".codex", "hooks.json"), "utf8"));
  assert.match(codexHooks.hooks.UserPromptSubmit[0].hooks[0].command, /git rev-parse --show-toplevel/);
});

test("refuses symlink targets and unmanaged TokenDiet TOML", async () => {
  const root = await temporaryProject("tokendiet-safe-integrate-");
  const outside = path.join(await temporaryProject("tokendiet-outside-"), "target.json");
  await fs.mkdir(path.join(root, ".claude"), { recursive: true });
  await fs.symlink(outside, path.join(root, ".claude", "settings.json"));
  await assert.rejects(installIntegrations(root, "claude"), /symbolic link/);

  await fs.rm(path.join(root, ".claude", "settings.json"));
  await fs.mkdir(path.join(root, ".codex"), { recursive: true });
  await fs.writeFile(path.join(root, ".codex", "config.toml"), "[mcp_servers.\"tokendiet\"]\ncommand = \"custom\"\n");
  await assert.rejects(installIntegrations(root, "codex"), /unmanaged TokenDiet MCP table/);
});

test("validates every file before changing any integration", async () => {
  const root = await temporaryProject("tokendiet-transaction-integrate-");
  await fs.mkdir(path.join(root, ".codex"), { recursive: true });
  await fs.mkdir(path.join(root, ".claude"), { recursive: true });
  const original = '{"description":"keep me"}\n';
  await fs.writeFile(path.join(root, ".codex", "hooks.json"), original);
  await fs.writeFile(path.join(root, ".claude", "settings.json"), "not json");
  await assert.rejects(installIntegrations(root), /Cannot safely update/);
  assert.equal(await fs.readFile(path.join(root, ".codex", "hooks.json"), "utf8"), original);
  await assert.rejects(fs.access(path.join(root, ".codex", "config.toml")));
});

test("refuses an unrelated Claude MCP server named tokendiet", async () => {
  const root = await temporaryProject("tokendiet-mcp-conflict-");
  await fs.writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { tokendiet: { command: "custom-server" } } }));
  await assert.rejects(installIntegrations(root, "claude"), /not managed by TokenDiet/);
});
