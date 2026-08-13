import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

export interface IndexedFile {
  path: string;
  bytes: number;
  mtimeMs: number;
  hash: string;
  tokens: number;
  terms: Record<string, number>;
}

export interface IndexStats {
  discovered: number;
  indexed: number;
  reused: number;
  removed: number;
  skipped: number;
  durationMs: number;
}

export interface RepositoryIndex {
  version: 2;
  root: string;
  createdAt: string;
  updatedAt: string;
  files: IndexedFile[];
  stats: IndexStats;
}

const IGNORE_DIRECTORIES = new Set([
  ".git", ".tokendiet", "node_modules", "dist", "build", "coverage", ".next",
  ".cache", ".turbo", "vendor", "target", "__pycache__", ".venv", "venv"
]);
const BINARY = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz",
  ".tar", ".woff", ".woff2", ".ttf", ".mp3", ".mp4", ".mov", ".sqlite", ".db",
  ".class", ".jar", ".exe", ".dll", ".so", ".dylib"
]);
const GENERATED = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*\.min\.(js|css)|.*\.map)$/i;

export const INDEX_PATH = ".tokendiet/index-v2.json";

async function safeStateFile(root: string, fileName: string, create: boolean): Promise<string> {
  const stateDirectory = path.join(root, ".tokendiet");
  try {
    const stat = await fs.lstat(stateDirectory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(".tokendiet must be a real directory inside the project");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    if (!create) return path.join(stateDirectory, fileName);
    try {
      await fs.mkdir(stateDirectory, { mode: 0o700 });
    } catch (mkdirError) {
      // Hooks and CLI commands can start together. Another trusted process may
      // create the state directory after our lstat but before mkdir.
      if ((mkdirError as { code?: string }).code !== "EEXIST") throw mkdirError;
    }
    const stat = await fs.lstat(stateDirectory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(".tokendiet must be a real directory inside the project");
  }
  const output = path.join(stateDirectory, fileName);
  try {
    if ((await fs.lstat(output)).isSymbolicLink()) throw new Error(`${path.relative(root, output)} must not be a symbolic link`);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  return output;
}

async function atomicStateWrite(output: string, content: string): Promise<void> {
  const temporary = `${output}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.rename(temporary, output);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function estimate(text: string): number {
  const ascii = (text.match(/[\x00-\x7F]/g) ?? []).length;
  return Math.max(1, Math.ceil(ascii / 4 + (text.length - ascii) / 1.5));
}

function globPattern(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/^\.\//, "").replace(/\/$/, "/**");
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`(^|/)${escaped}$`);
}

async function ignoreRules(root: string): Promise<RegExp[]> {
  const output: RegExp[] = [];
  for (const file of [".gitignore", ".tokendietignore"]) {
    try {
      const content = await fs.readFile(path.join(root, file), "utf8");
      for (const line of content.split(/\r?\n/)) {
        const rule = line.trim();
        if (rule && !rule.startsWith("#") && !rule.startsWith("!")) output.push(globPattern(rule));
      }
    } catch { /* optional */ }
  }
  return output;
}

async function discover(root: string): Promise<{ paths: string[]; skipped: number }> {
  const rules = await ignoreRules(root);
  const paths: string[] = [];
  let skipped = 0;
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name !== ".github") { skipped++; continue; }
      if (IGNORE_DIRECTORIES.has(entry.name)) { skipped++; continue; }
      const absolute = path.join(current, entry.name);
      const relative = path.relative(root, absolute).replaceAll(path.sep, "/");
      if (rules.some((rule) => rule.test(relative) || rule.test(`${relative}/`))) { skipped++; continue; }
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) {
        const extension = path.extname(relative).toLowerCase();
        if (BINARY.has(extension) || GENERATED.test(relative)) skipped++;
        else paths.push(relative);
      }
    }
  }
  await walk(root);
  paths.sort();
  return { paths, skipped };
}

function termFrequency(content: string): Record<string, number> {
  const frequencies: Record<string, number> = Object.create(null) as Record<string, number>;
  // The index is designed to be safe to commit or inspect. Remove common secret
  // assignments before deriving search terms so values never become index keys.
  const searchable = content
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/(api[_-]?key|access[_-]?token|client[_-]?secret|password|passwd|authorization|database_url)\s*[:=]\s*(["']?)[^\s,"'};]+\2/gi, "$1=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{12,}={0,2}\b/gi, "[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]");
  const raw = searchable.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [];
  for (const token of raw.slice(0, 250_000)) {
    const variants = new Set([token, ...token.split(/[_-]+/).filter((item) => item.length >= 2)]);
    for (const term of variants) frequencies[term] = Math.min(255, (frequencies[term] ?? 0) + 1);
  }
  return frequencies;
}

async function readCached(root: string): Promise<RepositoryIndex | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(await safeStateFile(root, "index-v2.json", false), "utf8")) as RepositoryIndex;
    return parsed.version === 2 && parsed.root === root ? parsed : undefined;
  } catch { return undefined; }
}

export async function indexRepository(rootInput: string, options: { force?: boolean; write?: boolean } = {}): Promise<RepositoryIndex> {
  const started = Date.now();
  const root = await fs.realpath(path.resolve(rootInput));
  const previous = options.force ? undefined : await readCached(root);
  const previousFiles = new Map((previous?.files ?? []).map((file) => [file.path, file]));
  const { paths, skipped } = await discover(root);
  const files: IndexedFile[] = [];
  let indexed = 0;
  let reused = 0;

  for (const relative of paths) {
    const absolute = path.join(root, relative);
    const stat = await fs.stat(absolute);
    if (stat.size > 1_000_000) continue;
    const cached = previousFiles.get(relative);
    if (cached && cached.bytes === stat.size && Math.trunc(cached.mtimeMs) === Math.trunc(stat.mtimeMs)) {
      files.push(cached); reused++; continue;
    }
    let content: string;
    try { content = await fs.readFile(absolute, "utf8"); } catch { continue; }
    if (content.includes("\u0000")) continue;
    files.push({
      path: relative, bytes: stat.size, mtimeMs: stat.mtimeMs,
      hash: crypto.createHash("sha256").update(content).digest("hex").slice(0, 16),
      tokens: estimate(content), terms: termFrequency(content)
    });
    indexed++;
  }
  const now = new Date().toISOString();
  const result: RepositoryIndex = {
    version: 2, root, createdAt: previous?.createdAt ?? now, updatedAt: now, files,
    stats: {
      discovered: paths.length, indexed, reused,
      removed: Math.max(0, previousFiles.size - files.filter((file) => previousFiles.has(file.path)).length),
      skipped, durationMs: Date.now() - started
    }
  };
  if (options.write !== false) {
    const output = await safeStateFile(root, "index-v2.json", true);
    await atomicStateWrite(output, `${JSON.stringify(result)}\n`);
  }
  return result;
}

export function scoreIndexedFile(file: IndexedFile, terms: string[]): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  const lowerPath = file.path.toLowerCase();
  for (const term of terms) {
    const pathHits = lowerPath.split(term).length - 1;
    const contentHits = Math.min(10, file.terms[term] ?? 0);
    if (pathHits) { score += pathHits * 12; reasons.push(`path:${term}`); }
    if (contentHits) { score += contentHits * 2; reasons.push(`content:${term}`); }
  }
  if (/(^|\/)(AGENTS\.md|CLAUDE\.md|README\.md|package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i.test(file.path)) {
    score += 8; reasons.push("project guidance");
  }
  if (/test|spec/i.test(file.path) && terms.some((term) => (file.terms[term] ?? 0) > 0)) {
    score += 4; reasons.push("related test");
  }
  score -= Math.min(8, file.tokens / 4000);
  return { score, reasons };
}
