# TokenDiet

> Make coding agents read less and understand more.

[![CI](https://github.com/1122112211223/tokendiet/actions/workflows/ci.yml/badge.svg)](https://github.com/1122112211223/tokendiet/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tokendiet-ai.svg)](https://www.npmjs.com/package/tokendiet-ai)
[![Open-source benchmark](https://img.shields.io/badge/benchmark-reproducible-1f883d)](https://1122112211223.github.io/tokendiet/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

TokenDiet is a local context optimizer for **Codex**, **Claude Code**, and other coding agents. It incrementally indexes a repository, ranks files and source symbols for a concrete task, removes unrelated code, enforces a hard token budget, and measures repeated file reads.

It does not proxy model traffic. Source code stays on your machine.

```text
Context: 126,420 → 18,730 estimated tokens
Reduction: 85.2% | Files: 17/1,284
Index: 3 changed, 1,281 reused in 42ms
```

## Install

Global CLI, one line:

```bash
npm install --global tokendiet-ai
```

The npm package is named `tokendiet-ai`; the short executable remains `tokendiet`.

Run without installing:

```bash
npx --yes --package tokendiet-ai tokendiet scan . --task "fix duplicate payment retries"
```

Install Codex and Claude Code hooks plus MCP configuration in one command:

```bash
npx --yes tokendiet-ai@0.2.1 integrate .
```

That portable setup pins the integration runner to version `0.2.1`. For lower startup latency, install it in the project first:

```bash
npm install --save-dev tokendiet-ai && npx tokendiet integrate .
```

TokenDiet merges its entries into existing agent configuration instead of replacing unrelated hooks, MCP servers, or settings.

## Quick start

Find the best files for a task:

```bash
tokendiet scan . --task "add rate limiting to the login endpoint" --budget 6000
```

Create a reviewable Markdown context pack:

```bash
tokendiet pack . \
  --task "add rate limiting to the login endpoint" \
  --budget 6000 \
  --output tokendiet-context.md
```

Give that file to an agent as its initial repository context. Let it request another file only when it can name the missing dependency or unanswered question.

## What ships in 0.2

- Syntax-aware symbol extraction for TypeScript, JavaScript, Python, Go, and Rust
- Task-focused symbol excerpts with a line-oriented fallback for prose and unsupported languages
- Incremental repository index at `.tokendiet/index-v2.json`
- Repeated file-read tracing with estimated avoidable context tokens
- Native Codex `SessionStart`, `UserPromptSubmit`, and `PostToolUse` hooks
- Native Claude Code lifecycle hooks
- Local STDIO MCP server with four tools
- VS Code extension with scan, pack, and savings commands
- Public benchmarks on pinned real open-source repositories
- Secret redaction, binary/generated-file filtering, and strict project-root boundaries
- Zero runtime npm dependencies

## How it works

```mermaid
flowchart LR
  A["Repository"] --> B["Incremental index"]
  T["Concrete task"] --> C["Path + term ranking"]
  B --> C
  C --> D["Language symbols"]
  D --> E["Budget selection"]
  E --> F["Secret redaction"]
  F --> G["CLI / Hooks / MCP / VS Code"]
  G --> H["Duplicate-read trace"]
```

1. `.gitignore`, `.tokendietignore`, generated-file rules, and binary filters define the candidate set.
2. The incremental index stores fingerprints, token estimates, and bounded term frequencies. It never stores source content.
3. Task terms score paths, content terms, project guidance, and related tests.
4. Supported source files are reduced to relevant declarations and their bodies. Other files use compact line windows.
5. Candidates are selected without exceeding the requested estimated-token budget.
6. Common credential shapes are redacted before excerpts leave the core pipeline.
7. Hooks can record read metadata so `tokendiet trace` exposes files an agent repeatedly loaded.

Token counts are deterministic, model-independent estimates. They are useful for relative comparisons and budgets, not as provider billing records.

## Commands

| Command | Purpose |
| --- | --- |
| `tokendiet scan [path] --task <text>` | Rank files and report estimated context reduction |
| `tokendiet pack [path] --task <text>` | Write a budgeted Markdown context pack |
| `tokendiet index [path]` | Create or incrementally refresh the repository index |
| `tokendiet stats [path]` | Show index health and repeated-read waste |
| `tokendiet trace [path]` | List duplicate reads by session |
| `tokendiet trace-record [path] --file <path>` | Record one read for custom integrations |
| `tokendiet integrate [path]` | Merge Codex and Claude Code hooks/MCP config |
| `tokendiet doctor [path]` | Check index and integration presence |
| `tokendiet init [path]` | Add starter ignore and usage files |

Common options:

```text
--budget <tokens>        Hard selected-context budget
--json                   Machine-readable output
--no-cache               Scan without reading or writing the index
--force-index            Rebuild every index entry
--agents codex|claude|all
```

## Syntax-aware excerpts

TokenDiet recognizes declaration boundaries without adding parser runtime dependencies:

| Language | Recognized declarations |
| --- | --- |
| TypeScript / JavaScript | functions, classes, interfaces, types, enums, methods, exported variables |
| Python | functions, async functions, classes, decorated definitions |
| Go | functions, methods, types, interfaces, structs |
| Rust | functions, structs, enums, traits, impl blocks, modules, type aliases |

The extractor keeps line numbers and enclosing declarations. If a source construct is incomplete or ambiguous, TokenDiet falls back to safe line excerpts instead of dropping the file.

## Incremental index

```bash
tokendiet index .
# Indexed 1284 files in 42ms (3 changed, 1281 reused).

tokendiet index . --force
```

The index contains repository-relative paths, sizes, modification times, short SHA-256 fingerprints, token estimates, and bounded search-term counts. Common secret assignments are removed before term extraction. The `.tokendiet/` directory is ignored by default.

## Duplicate-read detection

Hooks and custom clients append privacy-limited events to `.tokendiet/reads.ndjson`. An event contains a timestamp, agent, session id, repository-relative path, estimated tokens, and source tool name. It does not contain prompts, source text, tool output, or paths outside the repository.

```bash
tokendiet trace .
tokendiet trace . --session <session-id> --json
tokendiet stats .
```

The first read of a file is treated as useful. Later reads of the same file in the same session count toward estimated avoidable context.

## Codex and Claude Code

```bash
tokendiet integrate . --agents all
tokendiet doctor .
```

Generated project configuration:

| Client | Hooks | MCP |
| --- | --- | --- |
| Codex | `.codex/hooks.json` | `.codex/config.toml` |
| Claude Code | `.claude/settings.json` | `.mcp.json` |

`UserPromptSubmit` builds a small task pack before broad exploration. `PostToolUse` observes successful read-like operations and records metadata asynchronously. Every hook fails open, so TokenDiet cannot block the coding agent if indexing or parsing fails.

See [the integration guide](docs/integrations.md) for trust prompts, configuration, environment variables, protocol examples, and security boundaries.

## MCP server

The `tokendiet-mcp` executable exposes a local STDIO JSON-RPC server:

| Tool | Returns |
| --- | --- |
| `context_scan` | Ranked metadata and reduction estimate, without source contents |
| `context_pack` | Redacted Markdown context within token and character limits |
| `index_stats` | Index coverage, size, reuse, and refresh statistics |
| `read_trace` | Duplicate-read totals and highest-waste paths |

Supplied roots are resolved with `realpath` and must remain inside the connected project, including through symlinks.

## VS Code extension

The extension source is in [`packages/vscode`](packages/vscode). It provides:

- `TokenDiet: Scan Current Workspace`
- `TokenDiet: Pack Context`
- `TokenDiet: Show Savings`
- multi-root workspace selection
- cancellable progress
- an output channel with selected files and savings
- a persistent status-bar savings indicator

Install the release artifact:

```bash
code --install-extension tokendiet-vscode-0.2.0.vsix
```

The extension first uses a workspace-local TokenDiet install, then this repository's development build, then `npx` as a fallback. Task text is passed as a discrete process argument and is never concatenated into a shell command.

## Public benchmark

The [open-source leaderboard](https://1122112211223.github.io/tokendiet/) is generated from [`leaderboard/results.json`](leaderboard/results.json). Version 0.2 includes pinned JavaScript, Python, Go, and Rust repositories.

```bash
npm run benchmark:real
npm run leaderboard:validate
```

Every benchmark declares:

- a public repository and full commit SHA
- one concrete maintenance task
- a hard context budget
- a small, defensible required-file set
- selected files, retained source anchors, baseline tokens, selected tokens, reduction, and both recall metrics

Required-file and required source-anchor recall must both be 100%. A smaller pack that omits a declared file or named code anchor fails the benchmark. This is a retrieval test, not an end-to-end agent task-success claim or proof that the retained anchors are sufficient. See [the benchmark method](leaderboard/README.md).

## Ignore rules

`tokendiet init` creates a starter `.tokendietignore`. Supported patterns include:

```gitignore
fixtures/**
generated/
*.snapshot
private-notes.md
```

TokenDiet also reads `.gitignore`. Negated rules such as `!keep-this-file` are currently ignored rather than partially applied.

## JSON automation

```bash
tokendiet scan . \
  --task "optimize image upload" \
  --budget 6000 \
  --json > report.json
```

Scan JSON omits selected source contents. It includes the baseline, selected estimates, relevance reasons, file sizes, and index statistics.

## Privacy and security

- Scanning, indexing, packing, hooks, and MCP run locally.
- The real-repository benchmark is the only core command that intentionally accesses the network.
- Index and trace files do not store source contents.
- Secret redaction is defense in depth, not a guarantee. Review a generated pack before sharing it.
- Checked-in hook and MCP configuration is executable project configuration. Review it before trusting a repository.
- TokenDiet requires no Codex, Anthropic, OpenAI, or model API key.

Report vulnerabilities through GitHub private vulnerability reporting as described in [SECURITY.md](SECURITY.md).

## Development

Requirements: Node.js 20 or newer.

```bash
npm install
npm run check
node integrations/smoke-test.mjs
npm run check --prefix packages/vscode
npm run site:build
```

`npm run check` builds TypeScript, runs the unit suite, executes the synthetic recall benchmark, validates committed public results, and performs a self-scan.

Project details:

- [Architecture](docs/architecture.md)
- [Agent and MCP integrations](docs/integrations.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## Contributing

High-value contributions include parser fixtures for difficult language syntax, real task benchmarks with defensible required files, new hook event adapters, and ranking changes that improve reduction without reducing recall.

Please run the full check suite and include evidence for both context reduction and task-critical recall. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Trademark notice

TokenDiet is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by OpenAI or Anthropic. Codex and Claude are trademarks of their respective owners.

## License

[MIT](LICENSE)
