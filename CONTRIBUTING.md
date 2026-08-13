# Contributing to TokenDiet

Thank you for helping coding agents use smaller, better context.

## Development

Requirements: Node.js 20 or newer.

```bash
npm install
npm test
npm run benchmark
```

Keep runtime dependencies at zero unless a dependency produces a measurable improvement that cannot be implemented safely in the project. New ranking behavior should include tests and a benchmark case.

## Pull requests

1. Open an issue for large behavioral changes.
2. Add focused tests and explain the expected token and recall impact.
3. Run `npm run check`.
4. Keep generated `dist/` files updated because they are shipped in the npm package.

We evaluate optimization changes on two dimensions: token reduction and task-critical file recall. A smaller context that removes required code is a regression.

## Reporting bugs

Include the command, Node version, sanitized directory structure, expected result, and actual result. Never attach private source code, credentials, or an unredacted context pack.
