# Codex, Claude Code, and MCP integrations

TokenDiet can inject a small task-specific context before an agent starts reading broadly, expose the same optimizer as four MCP tools, and record repeated file reads without storing prompts, file contents, or tool output.

The integrations are local and have zero runtime dependencies. They require Node.js 20 or newer. Install both agents in a project with one command:

```bash
npx --yes tokendiet-ai@0.2.0 integrate .
```

For faster hooks with no `npx` registry lookup, keep the package as a project dependency:

```bash
npm install --save-dev tokendiet-ai
npx tokendiet integrate .
```

For repository development, build from source:

```bash
npm install
npm run build
```

## What gets installed

| File | Client | Purpose |
| --- | --- | --- |
| `.codex/config.toml` | Codex | Starts the pinned `tokendiet-mcp` package as a project-scoped STDIO server |
| `.codex/hooks.json` | Codex | Runs the SessionStart, UserPromptSubmit, and PostToolUse hooks |
| `.claude/settings.json` | Claude Code | Runs the same lifecycle hooks with Claude's project-root variable |
| `.mcp.json` | Claude Code | Shares the local TokenDiet MCP server with the project |

These checked-in files are examples that also make this repository self-hosting. In another repository, prefer `tokendiet integrate`; it safely merges TokenDiet entries and chooses direct local Node entry points when `tokendiet-ai` is installed. Otherwise it writes a pinned portable `npx` runner.

The installer refuses symbolic-link targets, invalid JSON shapes, incomplete managed TOML blocks, and unmanaged TokenDiet MCP tables. It validates all four files before writing and uses same-directory atomic replacement with rollback on failure.

## Codex

Codex discovers project hooks in `.codex/hooks.json` and project MCP servers in `.codex/config.toml`. Both are intentionally trust-gated. Open the repository in Codex, trust the project, then review and trust the hook definitions with `/hooks`. Inspect the MCP connection with `/mcp`.

The checked-in portable MCP entry is equivalent to:

```toml
[mcp_servers.tokendiet]
command = "npx"
args = ["--yes", "--package", "tokendiet-ai@0.2.0", "tokendiet-mcp"]
startup_timeout_sec = 20
tool_timeout_sec = 90
enabled = true
```

Codex uses newline-delimited JSON-RPC for STDIO MCP. TokenDiet also accepts and mirrors `Content-Length` framing, which is useful for older or generic JSON-RPC harnesses.

Official references: [Codex MCP](https://developers.openai.com/codex/mcp/) and [Codex hooks](https://developers.openai.com/codex/hooks/).

## Claude Code

Claude Code reads shareable project hooks from `.claude/settings.json` and project MCP servers from `.mcp.json`. Start Claude Code interactively once and approve the project-scoped server when prompted:

```bash
claude
/mcp
```

The `${CLAUDE_PROJECT_DIR}` hook placeholder is supplied by Claude Code. The MCP configuration uses `${CLAUDE_PROJECT_DIR:-.}` because project `.mcp.json` expansion requires a default when the variable is referenced in `command`, `args`, or `env`.

Official references: [Claude Code MCP](https://code.claude.com/docs/en/mcp) and [Claude Code hooks](https://code.claude.com/docs/en/hooks).

## Lifecycle behavior

### SessionStart

The hook injects a short reminder to use targeted TokenDiet context before broad exploration. It includes aggregate duplicate-read counts when a trace already exists. It does not scan the repository or inject source files at startup.

### UserPromptSubmit

The prompt becomes the ranking task for `buildContext`. The hook injects redacted excerpts under a small budget (1,200 estimated tokens by default). Override the budget for a process without changing project files:

```bash
TOKENDIET_HOOK_BUDGET=1800 codex
TOKENDIET_HOOK_BUDGET=1800 claude
```

The accepted range is 300–4,000 tokens. The hook caps its JSON context output at 9,000 characters so a vague prompt cannot flood the model context.

### PostToolUse

The hook observes successful read-like tools and read-only shell commands. It records only:

- timestamp
- agent and session id
- repository-relative file path
- estimated file tokens
- tool name

It never records prompts, source contents, command output, secrets, or paths outside the repository. Events are appended to `.tokendiet/reads.ndjson`, which is ignored by Git. PostToolUse runs asynchronously and always fails open.

All hook parsing is compatible with the shared Codex/Claude fields (`hook_event_name`, `cwd`, `session_id`, `tool_name`, and `tool_input`) plus common camelCase and Codex identifier variants. Invalid JSON, missing fields, inaccessible files, and scan failures produce no stdout and exit successfully, so an integration problem cannot block the coding agent.

## MCP protocol and tools

`dist/mcp.js` implements MCP protocol `2024-11-05` over STDIO JSON-RPC. It supports `initialize`, `notifications/initialized`, `ping`, `tools/list`, and `tools/call`.

### `context_scan`

Ranks files without returning source contents. Use it before asking an agent to inspect the repository broadly.

```json
{
  "task": "fix duplicate payment retries",
  "budget": 4000
}
```

### `context_pack`

Returns a redacted Markdown context pack. `maxCharacters` provides a second hard output guard in addition to the token budget.

```json
{
  "task": "fix duplicate payment retries",
  "budget": 4000,
  "maxCharacters": 30000
}
```

### `index_stats`

Reports current index coverage, total bytes/tokens, and incremental reuse. The default is read-only; pass `"refresh": true` to persist `.tokendiet/index-v2.json`.

### `read_trace`

Aggregates duplicate file reads and estimates avoidable tokens. Filter by `session`, and use `limit` to cap the returned duplicate list.

## Manual protocol check

Build and send one JSON-RPC message per line:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"manual","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node dist/mcp.js
```

For an automated NDJSON, `Content-Length`, tool-call, and hook smoke test:

```bash
node integrations/smoke-test.mjs
```

## Security and operational notes

- MCP tools restrict a supplied `root` to the connected project (or one of its subdirectories) and never upload repository data.
- `context_pack` applies TokenDiet's existing secret redaction before returning excerpts.
- Hook traces exclude external files, malformed paths, contents, and tool responses.
- Treat checked-in MCP and hook configuration as executable project configuration. Review changes before trusting them.
- If a hook becomes slow, lower `TOKENDIET_HOOK_BUDGET`; the prompt still proceeds when the hook times out or fails.
