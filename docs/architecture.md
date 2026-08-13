# Architecture

TokenDiet uses a deterministic local pipeline:

```text
repository → ignore rules → incremental metadata index → task scoring
           → language symbols / line excerpts → secret redaction
           → strict budget selection → CLI / hooks / MCP / VS Code
           → duplicate-read trace
```

## Design principles

- **Local first:** source code never leaves the machine.
- **Explainable:** every selected file includes human-readable relevance reasons.
- **Budget strict:** the selected context never exceeds the requested estimate.
- **Recall aware:** benchmarks must verify that task-critical files survive compression.
- **Agent agnostic:** output works with Codex, Claude Code, and other coding agents.

## Ranking

The ranker combines task-term hits in paths and indexed content terms, project-guidance boosts, related-test boosts, and a size penalty. Supported source files are reduced to relevant declarations; prose and unsupported languages use line-numbered windows around matching regions. Selection proceeds by score until the token budget is exhausted.

The index stores fingerprints and bounded search metadata, not source content. Unchanged files are reused by size and modification time. Changed files are hashed and reindexed. A final source read is performed only for selected candidates.

## Trust boundaries

- File discovery stays within the requested repository root.
- MCP roots are canonicalized and cannot escape the connected project through `..` or symlinks.
- Source excerpts are redacted before rendering or returning through MCP.
- Hook tracing records metadata only and fails open.
- Public benchmarks clone only explicitly declared repositories at full commit SHAs.

## Quality gates

The synthetic benchmark protects reduction and recall on every CI run. The real-repository suite covers JavaScript, Python, Go, and Rust with pinned inputs. Required-file recall is checked independently from the reported metric; a result cannot validate by merely claiming 100% recall.
