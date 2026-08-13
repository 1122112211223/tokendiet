# TokenDiet

> Make coding agents read less and understand more.

[![CI](https://github.com/1122112211223/tokendiet/actions/workflows/ci.yml/badge.svg)](https://github.com/1122112211223/tokendiet/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tokendiet.svg)](https://www.npmjs.com/package/tokendiet)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

TokenDiet builds a small, task-specific context pack for **Codex** and **Claude Code**. It scans a repository, explains why each file matters, and fits the best context inside a hard token budget.

```text
Context: 126,420 → 18,730 estimated tokens
Reduction: 85.2% | Files: 17/1,284
```

## Why

Coding agents repeatedly read broad repository context: generated files, stale docs, lockfiles, unrelated modules, and the same project instructions. Token dashboards show the cost after it happens. TokenDiet reduces the context before it is sent.

## Quick start

```bash
npx tokendiet scan . --task "fix duplicate charges in the payment API"
npx tokendiet pack . --task "fix duplicate charges" --budget 8000
```

Give `tokendiet-context.md` to Codex or Claude Code. The pack contains ranked source files, relevance reasons, and no model credentials or source uploads: everything runs locally.

### With Codex

```bash
tokendiet pack . --task "add rate limiting to the login endpoint" --budget 8000
codex "Use tokendiet-context.md as the initial repository context. Implement the task and request a file only if the pack is insufficient."
```

### With Claude Code

```bash
tokendiet pack . --task "add rate limiting to the login endpoint" --budget 8000
claude "Read tokendiet-context.md first. Implement the task and inspect additional files only when required."
```

TokenDiet does not proxy or modify either agent. It prepares a focused starting context that can also be inspected by a human.

## Commands

```bash
tokendiet scan [path] --task <text> [--budget 8000] [--json]
tokendiet pack [path] --task <text> [--budget 8000] [--output context.md]
tokendiet init [path]
```

## What the MVP does

- Recursively scans text files while excluding dependencies, generated output, binaries, lockfiles, and source maps.
- Scores path and content matches against the task, with boosts for project guidance and related tests.
- Selects the highest-value files that fit the budget.
- Produces human-readable reports, JSON for automation, or a portable Markdown context pack.
- Handles English and Chinese task text and estimates their token weight separately.
- Extracts relevant, line-numbered regions when a useful file is too large.
- Reads `.gitignore` and `.tokendietignore` and redacts common credential formats before writing a pack.

Token estimates are deliberately model-independent approximations. Exact billing varies by model and tokenizer.

## Ignore rules

Run `tokendiet init` to create a starter `.tokendietignore`. The syntax supports common glob forms such as:

```gitignore
fixtures/**
generated/
*.snapshot
private-notes.md
```

Negated ignore rules (`!keep-this-file`) are not supported in the current release.

## JSON automation

```bash
tokendiet scan . --task "optimize image upload" --budget 6000 --json > report.json
```

The report includes baseline and selected estimates, selected file reasons, byte sizes, and skipped-file counts. File contents are intentionally omitted from JSON scan output.

## Reproducible benchmark

```bash
npm run benchmark
```

The included synthetic repository contains 83 candidate files. Version 0.1.0 retains both task-critical payment files while reducing the estimated context by more than 90%. CI fails if required-file recall drops below 100% or reduction drops below 90%.

## Privacy and limitations

- Scanning and packing run locally and make no network requests.
- Secret redaction is defense in depth, not a guarantee. Review generated packs before sharing them.
- Token counts are estimates, not provider billing records.
- Ranking is lexical in v0.1.0; syntax-aware symbol and dependency analysis are planned.

## Roadmap

- Syntax-aware symbol extraction instead of whole-file inclusion
- Incremental repository index and duplicate-read detection
- Native Codex and Claude Code hooks
- `.tokendietignore` parsing and secret detection
- Public benchmark measuring token reduction *and task success rate*
- VS Code extension, MCP server, and GitHub Action

## Contributing

Useful contributions include new language parsers, reproducible agent traces, and benchmark tasks from real repositories. Please avoid benchmarks that measure compression without checking whether the coding task still succeeds.

## License

MIT
