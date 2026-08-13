# Public benchmark leaderboard

The leaderboard uses pinned commits from public open-source repositories. Every entry records the task, budget, required files, required source anchors, selected files, estimated reduction, file recall, and anchor recall.

This is a deterministic retrieval benchmark. It checks whether TokenDiet selected every declared file and retained small named source anchors within those excerpts. It does not run a coding agent, grade a patch, prove the anchors are sufficient, or claim end-to-end task success.

Run all pinned benchmarks:

```bash
npm run benchmark:real
```

The runner downloads only the repositories listed in `benchmarks.json`, checks out the exact commit, runs the current local TokenDiet build, and replaces `results.json`. A valid result must retain every declared task-critical file.

## Add a benchmark

Open a pull request that adds one entry to `benchmarks.json` and regenerates `results.json`. Use a public repository, a full 40-character commit SHA, a concrete maintenance task, and the smallest defensible set of files required to perform it. Do not submit private code, generated repositories, or tasks designed only to match filenames.

The ranking requires 100% required-file and source-anchor recall, then compares context reduction. Compression that drops either does not qualify. Required files and anchors are reviewable benchmark judgments, not ground-truth proofs that no additional context could help.
