# Architecture

TokenDiet uses a deterministic local pipeline:

```text
repository → ignore rules → text/binary filter → task scoring
           → relevant excerpts → secret redaction → budget selection
           → terminal report / JSON / Markdown context pack
```

## Design principles

- **Local first:** source code never leaves the machine.
- **Explainable:** every selected file includes human-readable relevance reasons.
- **Budget strict:** the selected context never exceeds the requested estimate.
- **Recall aware:** benchmarks must verify that task-critical files survive compression.
- **Agent agnostic:** output works with Codex, Claude Code, and other coding agents.

## Ranking

The MVP combines task-term hits in paths and content, project-guidance boosts, related-test boosts, and a size penalty. Large relevant files are converted into line-numbered excerpts around matching regions. Selection proceeds by score until the token budget is exhausted.

This heuristic is deliberately transparent. Future syntax-aware ranking should retain explanations and benchmark against the same recall requirement.
