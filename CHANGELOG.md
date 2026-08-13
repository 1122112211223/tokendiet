# Changelog

All notable changes will be documented here.

## 0.2.1 - 2026-08-13

- Fixed first-run state initialization when hooks, MCP requests, or CLI commands start concurrently.
- Preserved state-directory symlink validation after a concurrent creator wins the directory race.

## 0.2.0 - 2026-08-13

- Added syntax-aware TypeScript, JavaScript, Python, Go, and Rust symbol excerpts.
- Added a persistent incremental repository index with safe term metadata.
- Added duplicate file-read tracing and waste estimates.
- Added native project hooks for Codex and Claude Code.
- Added a zero-dependency local MCP server with four context tools.
- Added `integrate`, `index`, `stats`, `trace`, `trace-record`, and `doctor` commands.
- Added a VS Code extension and packaged VSIX artifact.
- Added reproducible real-repository benchmarks and a public GitHub Pages leaderboard.
- Changed the npm package name to `tokendiet-ai` because `tokendiet` is owned by another publisher. The CLI remains `tokendiet`.

## 0.1.0 — 2026-08-13

- Initial `scan`, `pack`, and `init` commands.
- Task-aware file scoring with hard token budgets.
- Relevant excerpts for oversized files.
- `.gitignore` and `.tokendietignore` support.
- Local secret redaction, JSON output, tests, and reproducible benchmark.
