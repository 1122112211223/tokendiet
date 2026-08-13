import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(root, "dist");
await fs.rm(output, { recursive: true, force: true });
await fs.mkdir(path.join(output, "data"), { recursive: true });
for (const file of ["index.html", "app.js", "theme.css"]) await fs.copyFile(path.join(root, "src", file), path.join(output, file));
await fs.copyFile(path.join(root, "..", "leaderboard", "results.json"), path.join(output, "data", "results.json"));
console.log(`Built leaderboard at ${output}`);
