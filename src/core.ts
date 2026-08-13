import fs from "node:fs/promises";
import path from "node:path";

export interface Candidate {
  path: string;
  bytes: number;
  tokens: number;
  originalTokens: number;
  score: number;
  reasons: string[];
  content: string;
}

export interface ContextResult {
  root: string;
  task: string;
  budget: number;
  scannedFiles: number;
  scannedTokens: number;
  selectedTokens: number;
  selected: Candidate[];
  skippedBinary: number;
}

const ALWAYS_IGNORE = new Set([
  ".git", "node_modules", "dist", "build", "coverage", ".next", ".cache",
  ".turbo", "vendor", "target", "__pycache__", ".venv", "venv"
]);

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip",
  ".gz", ".tar", ".woff", ".woff2", ".ttf", ".mp3", ".mp4", ".mov",
  ".sqlite", ".db", ".class", ".jar", ".exe", ".dll", ".so", ".dylib"
]);

const LOW_VALUE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*\.min\.(js|css)|.*\.map)$/i;
const IMPORTANT = /(^|\/)(AGENTS\.md|CLAUDE\.md|README\.md|package\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i;
const SECRET_PATTERNS = [
  /(api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*(["']?)[^\s"']{8,}\2/gi,
  /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g
];

export function estimateTokens(text: string): number {
  const ascii = (text.match(/[\x00-\x7F]/g) ?? []).length;
  return Math.max(1, Math.ceil(ascii / 4 + (text.length - ascii) / 1.5));
}

export function taskTerms(task: string): string[] {
  return [...new Set(task.toLowerCase().split(/[^\p{L}\p{N}_-]+/u)
    .filter((term) => term.length >= 2 && !["the", "and", "for", "with", "from", "this", "that", "如何", "一个"].includes(term)))];
}

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((value, pattern) => value.replace(pattern, (match, key) =>
    key && !String(key).startsWith("sk-") && !String(key).startsWith("gh") ? `${key}=[REDACTED]` : "[REDACTED]"
  ), text);
}

function globPattern(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/^\.\//, "").replace(/\/$/, "/**");
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`(^|/)${escaped}$`);
}

async function loadIgnoreRules(root: string): Promise<RegExp[]> {
  const rules: RegExp[] = [];
  for (const file of [".gitignore", ".tokendietignore"]) {
    try {
      const content = await fs.readFile(path.join(root, file), "utf8");
      for (const line of content.split(/\r?\n/)) {
        const rule = line.trim();
        if (rule && !rule.startsWith("#") && !rule.startsWith("!")) rules.push(globPattern(rule));
      }
    } catch { /* optional file */ }
  }
  return rules;
}

function relevantExcerpt(content: string, terms: string[], maxTokens: number): string {
  if (estimateTokens(content) <= maxTokens) return content;
  const lines = content.split("\n");
  const matches = new Set<number>();
  for (let index = 0; index < lines.length; index++) {
    const lower = lines[index].toLowerCase();
    if (terms.some((term) => lower.includes(term))) {
      for (let around = Math.max(0, index - 4); around <= Math.min(lines.length - 1, index + 8); around++) matches.add(around);
    }
  }
  if (!matches.size) for (let index = 0; index < Math.min(lines.length, 80); index++) matches.add(index);
  const ordered = [...matches].sort((a, b) => a - b);
  const output: string[] = [];
  let previous = -2;
  for (const index of ordered) {
    if (index > previous + 1) output.push("// … omitted unrelated lines …");
    const next = `${String(index + 1).padStart(5)} | ${lines[index]}`;
    if (estimateTokens([...output, next].join("\n")) > maxTokens) break;
    output.push(next);
    previous = index;
  }
  return output.join("\n");
}

async function walk(root: string, current: string, output: string[], ignores: RegExp[]): Promise<void> {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    if (ALWAYS_IGNORE.has(entry.name)) continue;
    const absolute = path.join(current, entry.name);
    const relative = path.relative(root, absolute).replaceAll(path.sep, "/");
    if (ignores.some((rule) => rule.test(relative) || rule.test(`${relative}/`))) continue;
    if (entry.isDirectory()) await walk(root, absolute, output, ignores);
    else if (entry.isFile()) output.push(relative);
  }
}

export async function buildContext(rootInput: string, task: string, budget = 8000): Promise<ContextResult> {
  const root = path.resolve(rootInput);
  const paths: string[] = [];
  const ignores = await loadIgnoreRules(root);
  await walk(root, root, paths, ignores);
  const terms = taskTerms(task);
  const candidates: Candidate[] = [];
  let skippedBinary = 0;
  let scannedTokens = 0;

  for (const relative of paths) {
    const extension = path.extname(relative).toLowerCase();
    if (BINARY_EXTENSIONS.has(extension) || LOW_VALUE.test(relative)) {
      skippedBinary++;
      continue;
    }
    const absolute = path.join(root, relative);
    const stat = await fs.stat(absolute);
    if (stat.size > 512_000) continue;
    let content: string;
    try { content = await fs.readFile(absolute, "utf8"); } catch { skippedBinary++; continue; }
    if (content.includes("\u0000")) { skippedBinary++; continue; }
    const originalTokens = estimateTokens(content);
    scannedTokens += originalTokens;
    const haystack = `${relative}\n${content.slice(0, 100_000)}`.toLowerCase();
    const reasons: string[] = [];
    let score = 0;
    for (const term of terms) {
      const nameHits = relative.toLowerCase().split(term).length - 1;
      const contentHits = Math.min(10, haystack.split(term).length - 1);
      if (nameHits) { score += nameHits * 12; reasons.push(`path:${term}`); }
      if (contentHits) { score += contentHits * 2; reasons.push(`content:${term}`); }
    }
    if (IMPORTANT.test(relative)) { score += 8; reasons.push("project guidance"); }
    if (/test|spec/i.test(relative) && terms.some((term) => haystack.includes(term))) {
      score += 4; reasons.push("related test");
    }
    score -= Math.min(8, originalTokens / 4000);
    const excerpt = redactSecrets(relevantExcerpt(content, terms, Math.max(250, Math.min(2000, budget / 3))));
    const tokens = estimateTokens(excerpt);
    if (tokens < originalTokens) reasons.push(`excerpt:${originalTokens}→${tokens}`);
    candidates.push({ path: relative, bytes: stat.size, tokens, originalTokens, score, reasons, content: excerpt });
  }

  candidates.sort((a, b) => b.score - a.score || a.tokens - b.tokens || a.path.localeCompare(b.path));
  const selected: Candidate[] = [];
  let selectedTokens = 0;
  for (const item of candidates) {
    if (item.score <= 0 && selected.length > 0) continue;
    if (selectedTokens + item.tokens > budget) continue;
    selected.push(item);
    selectedTokens += item.tokens;
  }
  return { root, task, budget, scannedFiles: candidates.length, scannedTokens, selectedTokens, selected, skippedBinary };
}

export function renderMarkdown(result: ContextResult): string {
  const header = [
    "# TokenDiet context pack", "", `Task: ${result.task}`,
    `Budget: ${result.selectedTokens}/${result.budget} estimated tokens`, ""
  ];
  const files = result.selected.flatMap((file) => [
    `## ${file.path}`, `Relevance: ${file.reasons.join(", ") || "compact project context"}`, "",
    "```", file.content, "```", ""
  ]);
  return [...header, ...files].join("\n");
}
