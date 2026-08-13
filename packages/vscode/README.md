# TokenDiet for VS Code

Build a small, task-focused context pack before sending a repository to Codex or Claude Code. The extension runs the open-source TokenDiet CLI locally; it does not upload source code.

## Commands

Open the Command Palette (`Cmd/Ctrl+Shift+P`) and run:

- **TokenDiet: Scan Current Workspace** — describe a task, choose a token budget, and measure the estimated context reduction.
- **TokenDiet: Pack Context** — scan the workspace and save the selected excerpts as a Markdown context pack.
- **TokenDiet: Show Savings** — reopen the latest report. The latest reduction also appears in the status bar.

Multi-root workspaces use a Quick Pick so you can choose the folder to scan. Long-running CLI processes are cancellable from VS Code's progress notification.

## CLI discovery

The extension chooses the first available CLI in this order:

1. `<workspace>/node_modules/.bin/tokendiet`
2. The repository `dist/cli.js` when running this extension from a TokenDiet source checkout
3. `npx --yes tokendiet-ai`

For predictable, offline operation, install TokenDiet in the workspace:

```bash
npm install --save-dev tokendiet-ai
```

No shell command is assembled from your task. The extension starts the CLI directly and passes each value as a separate process argument.

## Settings

- `tokendiet.tokenBudget` (default `8000`) — the budget offered by Scan and Pack.
- `tokendiet.npxPackage` (default `tokendiet-ai`) — package used by the npx fallback.

## Development

```bash
cd packages/vscode
npm install
npm test
```

Press `F5` in VS Code with this folder open to start an Extension Development Host. To build a VSIX after installing `@vscode/vsce` separately:

```bash
npx @vscode/vsce package --no-dependencies
```

The extension has no runtime npm dependencies, so `--no-dependencies` also keeps
monorepo workspace links out of the VSIX. TypeScript and the Node/VS Code type
declarations are development-only.

## Privacy

TokenDiet scans and packs files on the same machine (or remote extension host) where the workspace is open. Task text is hidden in the Output channel's displayed command. The generated Markdown pack can contain selected source excerpts; review it before sharing.

## License

MIT
