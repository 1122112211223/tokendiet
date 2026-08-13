import fs from "node:fs/promises";
import path from "node:path";
import { indexRepository, scoreIndexedFile, type IndexStats } from "./indexer.js";
import { selectRelevantSymbols, type SymbolInfo } from "./symbols.js";

export interface Candidate {
  path: string;
  bytes: number;
  tokens: number;
  originalTokens: number;
  score: number;
  reasons: string[];
  content: string;
  symbols: Array<Pick<SymbolInfo, "name" | "kind" | "startLine" | "endLine">>;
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
  indexStats: IndexStats;
}
const SECRET_PATTERNS = [
  /(api[_-]?key|access[_-]?token|client[_-]?secret|password|passwd|authorization|database_url)\s*[:=]\s*(["']?)[^\s,"'};]{8,}\2/gi,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{12,}={0,2}\b/gi,
  /\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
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
    typeof key === "string" && key && !key.startsWith("sk-") && !key.startsWith("gh") ? `${key}=[REDACTED]` : "[REDACTED]"
  ), text);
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
    const separator = index > previous + 1 && output.length ? "// … omitted unrelated lines …" : undefined;
    const next = `${String(index + 1).padStart(5)} | ${lines[index]}`;
    const prefix = separator ? [...output, separator] : output;
    if (estimateTokens([...prefix, next].join("\n")) > maxTokens) continue;
    if (separator) output.push(separator);
    output.push(next);
    previous = index;
  }
  return output.join("\n");
}

function renderCandidate(file: Candidate): string {
  return [
    `## ${redactSecrets(file.path)}`,
    `Relevance: ${redactSecrets(file.reasons.join(", ") || "compact project context")}`,
    "", "```", file.content, "```", ""
  ].join("\n");
}

export async function buildContext(
  rootInput: string, task: string, budget = 8000,
  options: { cache?: boolean; forceIndex?: boolean } = {}
): Promise<ContextResult> {
  if (!Number.isFinite(budget) || budget < 100) throw new Error("budget must be a finite number of at least 100");
  const root = path.resolve(rootInput);
  const index = await indexRepository(root, {
    force: options.cache === false || options.forceIndex,
    write: options.cache !== false
  });
  const terms = taskTerms(task);
  const ranked = index.files.map((file) => ({ file, ...scoreIndexedFile(file, terms) }));
  ranked.sort((a, b) => b.score - a.score || a.file.tokens - b.file.tokens || a.file.path.localeCompare(b.file.path));
  const selected: Candidate[] = [];
  const baseResult: ContextResult = {
    root, task, budget, scannedFiles: index.files.length,
    scannedTokens: index.files.reduce((sum, file) => sum + file.tokens, 0),
    selectedTokens: budget, selected,
    skippedBinary: index.stats.skipped, indexStats: index.stats
  };
  let selectedTokens = estimateTokens(renderMarkdown(baseResult));
  if (selectedTokens > budget) throw new Error("task description and context-pack header exceed the token budget");
  for (const item of ranked) {
    if (item.score <= 0 && selected.length > 0) continue;
    let content: string;
    try { content = await fs.readFile(path.join(root, item.file.path), "utf8"); } catch { continue; }
    const fileBudget = Math.max(160, Math.min(1600, budget / 4));
    const symbolSelection = selectRelevantSymbols(content, item.file.path, terms, fileBudget);
    const excerpt = redactSecrets(symbolSelection.content || relevantExcerpt(content, terms, fileBudget));
    const tokens = estimateTokens(excerpt);
    if (!excerpt.trim()) continue;
    const reasons = [...item.reasons];
    if (symbolSelection.symbols.length) reasons.push(`symbols:${symbolSelection.symbols.map((symbol) => symbol.name).slice(0, 4).join(",")}`);
    if (tokens < item.file.tokens) reasons.push(`excerpt:${item.file.tokens}→${tokens}`);
    const candidate: Candidate = {
      path: item.file.path, bytes: item.file.bytes, tokens, originalTokens: item.file.tokens,
      score: item.score, reasons, content: excerpt,
      symbols: symbolSelection.symbols.map(({ name, kind, startLine, endLine }) => ({ name, kind, startLine, endLine }))
    };
    const projected = renderMarkdown({
      root, task, budget, scannedFiles: index.files.length,
      scannedTokens: index.files.reduce((sum, file) => sum + file.tokens, 0),
      selectedTokens: budget, selected: [...selected, candidate],
      skippedBinary: index.stats.skipped, indexStats: index.stats
    });
    const projectedTokens = estimateTokens(projected);
    if (projectedTokens > budget) continue;
    selected.push(candidate);
    selectedTokens = projectedTokens;
  }
  return { ...baseResult, selectedTokens, selected };
}

export function renderMarkdown(result: ContextResult): string {
  const header = [
    "# TokenDiet context pack", "", `Task: ${redactSecrets(result.task)}`,
    `Budget: ${result.selectedTokens}/${result.budget} estimated tokens`, ""
  ];
  return `${header.join("\n")}${result.selected.map(renderCandidate).join("\n")}`;
}
