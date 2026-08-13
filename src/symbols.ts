/**
 * Dependency-free, best-effort symbol extraction for the languages that make
 * up most coding-agent repositories. This deliberately favours useful context
 * slices over pretending to be a complete compiler parser.
 */

export type SymbolKind =
  | "class"
  | "interface"
  | "enum"
  | "type"
  | "function"
  | "method"
  | "namespace"
  | "struct"
  | "trait"
  | "impl"
  | "module"
  | "constant"
  | "macro";

export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  /** 1-based, inclusive. Includes an immediately preceding doc comment/attribute. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  content: string;
}

export interface SelectedSymbols {
  content: string;
  symbols: SymbolInfo[];
}

type Language = "typescript" | "python" | "go" | "rust";

interface MutableSymbol extends SymbolInfo {
  declarationLine: number;
  declarationIndent: number;
  bodyStartLine?: number;
}

const TS_EXTENSIONS = new Set(["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"]);

function languageForPath(filePath: string): Language | undefined {
  const clean = filePath.toLowerCase().split(/[?#]/, 1)[0];
  const extension = clean.includes(".") ? clean.slice(clean.lastIndexOf(".") + 1) : "";
  if (TS_EXTENSIONS.has(extension)) return "typescript";
  if (extension === "py" || extension === "pyi") return "python";
  if (extension === "go") return "go";
  if (extension === "rs") return "rust";
  return undefined;
}

function indentation(line: string): number {
  let width = 0;
  for (const character of line) {
    if (character === " ") width++;
    else if (character === "\t") width += 4;
    else break;
  }
  return width;
}

function estimateTokens(text: string): number {
  const ascii = (text.match(/[\x00-\x7F]/g) ?? []).length;
  return text.length === 0 ? 0 : Math.max(1, Math.ceil(ascii / 4 + (text.length - ascii) / 1.5));
}

function symbolFromLines(
  lines: string[], name: string, kind: SymbolKind, declarationLine: number,
  endLine: number, language: Language, bodyStartLine?: number
): MutableSymbol {
  const startLine = leadingContextStart(lines, declarationLine, language);
  const safeEnd = Math.max(declarationLine, Math.min(lines.length - 1, endLine));
  return {
    name,
    kind,
    startLine: startLine + 1,
    endLine: safeEnd + 1,
    content: lines.slice(startLine, safeEnd + 1).join("\n"),
    declarationLine,
    declarationIndent: indentation(lines[declarationLine] ?? ""),
    bodyStartLine
  };
}

function isLineComment(line: string, language: Language): boolean {
  const trimmed = line.trim();
  return language === "python" ? trimmed.startsWith("#") : trimmed.startsWith("//");
}

function annotationPrefix(line: string, language: Language): boolean {
  const trimmed = line.trimStart();
  if (language === "python" || language === "typescript") return trimmed.startsWith("@");
  if (language === "rust") return trimmed.startsWith("#[") || trimmed.startsWith("#![");
  return false;
}

/** Find contiguous documentation comments and possibly multi-line attributes. */
function leadingContextStart(lines: string[], declarationLine: number, language: Language): number {
  let start = declarationLine;
  while (start > 0) {
    const immediate = lines[start - 1];
    if (!immediate.trim()) break;

    if (isLineComment(immediate, language)) {
      start--;
      continue;
    }

    if (language !== "python" && immediate.trimEnd().endsWith("*/")) {
      let cursor = start - 1;
      while (cursor >= 0 && !lines[cursor].includes("/*")) cursor--;
      if (cursor >= 0) {
        start = cursor;
        continue;
      }
    }

    if (annotationPrefix(immediate, language)) {
      start--;
      continue;
    }

    // Multi-line decorators/attributes end immediately above the declaration.
    // Only accept the range if it can be traced back to an actual annotation,
    // which avoids swallowing the tail of the previous function body.
    let annotationStart = -1;
    for (let cursor = start - 1; cursor >= Math.max(0, start - 30); cursor--) {
      if (!lines[cursor].trim()) break;
      if (annotationPrefix(lines[cursor], language)) {
        annotationStart = cursor;
        break;
      }
      if (indentation(lines[cursor]) < indentation(lines[declarationLine])) break;
    }
    if (annotationStart >= 0) {
      start = annotationStart;
      continue;
    }
    break;
  }
  return start;
}

/**
 * Blank comments and string literals while keeping every line and character
 * position stable. Braces in comments, templates and regex literals therefore
 * cannot terminate a declaration early.
 */
function maskCStyle(lines: string[], language: Language): string[] {
  const output: string[] = [];
  let blockComment = false;
  let quote = "";
  let rawRustHashes = -1;

  for (const line of lines) {
    const chars = [...line];
    const masked = [...line];
    let escaped = false;
    let previousSignificant = "";

    for (let index = 0; index < chars.length; index++) {
      const character = chars[index];
      const next = chars[index + 1] ?? "";

      if (blockComment) {
        masked[index] = " ";
        if (character === "*" && next === "/") {
          masked[index + 1] = " ";
          index++;
          blockComment = false;
        }
        continue;
      }

      if (rawRustHashes >= 0) {
        masked[index] = " ";
        if (character === '"') {
          let hashes = 0;
          while (chars[index + 1 + hashes] === "#") hashes++;
          if (hashes === rawRustHashes) {
            for (let count = 1; count <= hashes; count++) masked[index + count] = " ";
            index += hashes;
            rawRustHashes = -1;
          }
        }
        continue;
      }

      if (quote) {
        masked[index] = " ";
        if (escaped) escaped = false;
        else if (character === "\\" && quote !== "`") escaped = true;
        else if (character === quote) quote = "";
        continue;
      }

      if (character === "/" && next === "/") {
        for (let rest = index; rest < chars.length; rest++) masked[rest] = " ";
        break;
      }
      if (character === "/" && next === "*") {
        masked[index] = masked[index + 1] = " ";
        index++;
        blockComment = true;
        continue;
      }

      if (language === "rust" && character === "r") {
        let cursor = index + 1;
        while (chars[cursor] === "#") cursor++;
        if (chars[cursor] === '"') {
          rawRustHashes = cursor - index - 1;
          for (let blank = index; blank <= cursor; blank++) masked[blank] = " ";
          index = cursor;
          continue;
        }
      }

      if (character === '"' || character === "`" || character === "'") {
        // In Rust, 'a is normally a lifetime rather than a character literal.
        if (language === "rust" && character === "'" && /[A-Za-z_]/.test(next) && chars[index + 2] !== "'") {
          previousSignificant = character;
          continue;
        }
        quote = character;
        masked[index] = " ";
        continue;
      }

      // A small JS regex heuristic covers the common `= /[{}]/` case without
      // confusing ordinary division with a regular expression.
      if (language === "typescript" && character === "/" && /[=(:,[!&|?{};>]/.test(previousSignificant || "=")) {
        masked[index] = " ";
        let regexEscaped = false;
        for (let cursor = index + 1; cursor < chars.length; cursor++) {
          masked[cursor] = " ";
          if (regexEscaped) regexEscaped = false;
          else if (chars[cursor] === "\\") regexEscaped = true;
          else if (chars[cursor] === "/") {
            index = cursor;
            break;
          }
        }
        continue;
      }

      if (!/\s/.test(character)) previousSignificant = character;
    }
    output.push(masked.join(""));
  }
  return output;
}

function maskPython(lines: string[]): string[] {
  const output: string[] = [];
  let triple = "";
  for (const line of lines) {
    const chars = [...line];
    const masked = [...line];
    let quote = "";
    let escaped = false;
    for (let index = 0; index < chars.length; index++) {
      const sequence = chars.slice(index, index + 3).join("");
      if (triple) {
        masked[index] = " ";
        if (sequence === triple) {
          masked[index + 1] = masked[index + 2] = " ";
          index += 2;
          triple = "";
        }
        continue;
      }
      if (quote) {
        masked[index] = " ";
        if (escaped) escaped = false;
        else if (chars[index] === "\\") escaped = true;
        else if (chars[index] === quote) quote = "";
        continue;
      }
      if (sequence === "'''" || sequence === '\"\"\"') {
        triple = sequence;
        masked[index] = masked[index + 1] = masked[index + 2] = " ";
        index += 2;
      } else if (chars[index] === "'" || chars[index] === '"') {
        quote = chars[index];
        masked[index] = " ";
      } else if (chars[index] === "#") {
        for (let rest = index; rest < chars.length; rest++) masked[rest] = " ";
        break;
      }
    }
    output.push(masked.join(""));
  }
  return output;
}

function braceDelta(line: string): number {
  let depth = 0;
  for (const character of line) {
    if (character === "{") depth++;
    else if (character === "}") depth--;
  }
  return depth;
}

function firstCharacter(lines: string[], fromLine: number, character: string, limit = 120): [number, number] | undefined {
  let round = 0;
  let square = 0;
  for (let line = fromLine; line < Math.min(lines.length, fromLine + limit); line++) {
    for (let column = 0; column < lines[line].length; column++) {
      const current = lines[line][column];
      if (current === "(") round++;
      else if (current === ")") round--;
      else if (current === "[") square++;
      else if (current === "]") square--;
      else if (current === character && round <= 0 && square <= 0) return [line, column];
      else if (current === ";" && character === "{" && round <= 0 && square <= 0) return undefined;
    }
  }
  return undefined;
}

function firstCharacterAfter(lines: string[], fromLine: number, fromColumn: number, character: string, limit = 120): [number, number] | undefined {
  let round = 0;
  let square = 0;
  for (let line = fromLine; line < Math.min(lines.length, fromLine + limit); line++) {
    const start = line === fromLine ? fromColumn + 1 : 0;
    for (let column = start; column < lines[line].length; column++) {
      const current = lines[line][column];
      if (current === "(") round++;
      else if (current === ")") round--;
      else if (current === "[") square++;
      else if (current === "]") square--;
      else if (current === character && round <= 0 && square <= 0) return [line, column];
      else if (current === ";" && character === "{" && round <= 0 && square <= 0) return undefined;
    }
  }
  return undefined;
}

function matchingBracePosition(lines: string[], openLine: number, openColumn: number): [number, number] {
  let depth = 0;
  for (let line = openLine; line < lines.length; line++) {
    const start = line === openLine ? openColumn : 0;
    for (let column = start; column < lines[line].length; column++) {
      if (lines[line][column] === "{") depth++;
      else if (lines[line][column] === "}" && --depth === 0) return [line, column];
    }
  }
  return [lines.length - 1, Math.max(0, (lines.at(-1)?.length ?? 1) - 1)];
}

function statementTerminator(lines: string[], fromLine: number, limit = 120): number | undefined {
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let line = fromLine; line < Math.min(lines.length, fromLine + limit); line++) {
    for (const character of lines[line]) {
      if (character === "(") round++;
      else if (character === ")") round--;
      else if (character === "[") square++;
      else if (character === "]") square--;
      else if (character === "{") curly++;
      else if (character === "}") curly--;
      else if (character === ";" && round <= 0 && square <= 0 && curly <= 0) return line;
    }
  }
  return undefined;
}

function statementEnd(lines: string[], fromLine: number, limit = 120): number {
  return statementTerminator(lines, fromLine, limit) ?? fromLine;
}

function nextSignificant(lines: string[], line: number, column: number): [number, number, string] | undefined {
  for (let cursorLine = line; cursorLine < lines.length; cursorLine++) {
    const start = cursorLine === line ? column + 1 : 0;
    for (let cursorColumn = start; cursorColumn < lines[cursorLine].length; cursorColumn++) {
      const value = lines[cursorLine][cursorColumn];
      if (!/\s/.test(value)) return [cursorLine, cursorColumn, value];
    }
  }
  return undefined;
}

function blockOrStatementEnd(masked: string[], fromLine: number, preferStatement = false): { end: number; body?: number } {
  const semicolon = statementTerminator(masked, fromLine);
  let open = firstCharacter(masked, fromLine, "{");
  if (!open || (semicolon !== undefined && semicolon < open[0])) {
    return { end: semicolon ?? fromLine };
  }

  // TypeScript return types and unions may contain one or more balanced object
  // types before the executable body. Walk top-level tokens until a semicolon
  // ends the declaration or a brace is followed by syntax that can only begin
  // a function/class body.
  let close = matchingBracePosition(masked, open[0], open[1]);
  for (;;) {
    const next = nextSignificant(masked, close[0], close[1]);
    if (!next || next[2] === ";") {
      if (preferStatement && semicolon !== undefined) return { end: semicolon };
      break;
    }
    if (next[2] === "|") {
      const unionOpen = firstCharacterAfter(masked, next[0], next[1], "{");
      if (!unionOpen) break;
      open = unionOpen;
      close = matchingBracePosition(masked, open[0], open[1]);
      continue;
    }
    if (next[2] !== "{") break;
    open = [next[0], next[1]];
    close = matchingBracePosition(masked, open[0], open[1]);
  }
  return { end: close[0], body: open[0] };
}

function extractTypeScript(lines: string[]): MutableSymbol[] {
  const masked = maskCStyle(lines, "typescript");
  const symbols: MutableSymbol[] = [];
  const classes: MutableSymbol[] = [];

  for (let line = 0; line < masked.length; line++) {
    const source = masked[line];
    let match = source.match(/^\s*(?:(?:export|default|declare)\s+)*(?:abstract\s+)?(class|interface|enum|namespace|module)\s+([A-Za-z_$][\w$]*)/);
    if (match) {
      const kind = (match[1] === "module" ? "namespace" : match[1]) as SymbolKind;
      const span = blockOrStatementEnd(masked, line);
      const symbol = symbolFromLines(lines, match[2], kind, line, span.end, "typescript", span.body);
      symbols.push(symbol);
      if (kind === "class") classes.push(symbol);
      continue;
    }

    match = source.match(/^\s*(?:(?:export|default|declare)\s+)*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/);
    if (match) {
      const span = blockOrStatementEnd(masked, line);
      symbols.push(symbolFromLines(lines, match[1], "function", line, span.end, "typescript", span.body));
      continue;
    }

    match = source.match(/^\s*(?:(?:export|declare)\s+)*type\s+([A-Za-z_$][\w$]*)\b/);
    if (match) {
      const span = blockOrStatementEnd(masked, line, true);
      symbols.push(symbolFromLines(lines, match[1], "type", line, span.end, "typescript", span.body));
      continue;
    }

    match = source.match(/^\s*(?:(?:export|default|declare)\s+)*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/);
    if (match) {
      const signature = masked.slice(line, Math.min(masked.length, line + 40)).join("\n");
      const firstTerminator = signature.search(/[;{}]/);
      const arrow = signature.indexOf("=>");
      const functionExpression = /\bfunction\b/.exec(signature)?.index ?? -1;
      if ((arrow >= 0 && (firstTerminator < 0 || arrow < firstTerminator)) || functionExpression >= 0) {
        const span = blockOrStatementEnd(masked, line);
        symbols.push(symbolFromLines(lines, match[1], "function", line, span.end, "typescript", span.body));
      }
    }
  }

  // Methods are useful only at the direct class-body depth. This prevents an
  // `if (...) {` or nested callback from looking like a method declaration.
  const forbidden = new Set(["if", "for", "while", "switch", "catch", "with", "return", "function"]);
  for (const parent of classes) {
    if (parent.bodyStartLine === undefined) continue;
    let depth = 0;
    for (let line = parent.bodyStartLine; line < parent.endLine; line++) {
      const current = masked[line];
      const depthBefore = depth;
      depth += braceDelta(current);
      if (line === parent.bodyStartLine || depthBefore !== 1) continue;

      const method = current.match(/^\s*(?:(?:public|private|protected|static|abstract|readonly|override|declare|async|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*|constructor)\s*(?:<[^>{};]*>)?\s*\(/);
      const arrow = current.match(/^\s*(?:(?:public|private|protected|static|readonly|override|declare)\s+)*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
      const name = method?.[1] ?? arrow?.[1];
      if (!name || forbidden.has(name)) continue;
      const span = blockOrStatementEnd(masked, line);
      symbols.push(symbolFromLines(lines, name, "method", line, span.end, "typescript", span.body));
    }
  }
  return deduplicate(symbols);
}

function pythonSignatureEnd(masked: string[], start: number): number {
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let line = start; line < Math.min(masked.length, start + 100); line++) {
    for (const character of masked[line]) {
      if (character === "(") round++;
      else if (character === ")") round--;
      else if (character === "[") square++;
      else if (character === "]") square--;
      else if (character === "{") curly++;
      else if (character === "}") curly--;
      else if (character === ":" && round <= 0 && square <= 0 && curly <= 0) return line;
    }
  }
  return start;
}

function trimPythonEnd(lines: string[], end: number, minimum: number): number {
  while (end > minimum && (!lines[end].trim() || lines[end].trimStart().startsWith("#"))) end--;
  return end;
}

function extractPython(lines: string[]): MutableSymbol[] {
  const masked = maskPython(lines);
  const symbols: MutableSymbol[] = [];
  for (let line = 0; line < masked.length; line++) {
    const match = masked[line].match(/^(\s*)(?:(async)\s+)?(def|class)\s+([A-Za-z_]\w*)\b/);
    if (!match) continue;
    const indent = indentation(lines[line]);
    const signatureEnd = pythonSignatureEnd(masked, line);
    let end = lines.length - 1;
    for (let cursor = signatureEnd + 1; cursor < masked.length; cursor++) {
      if (!masked[cursor].trim()) continue;
      if (indentation(lines[cursor]) <= indent) {
        end = cursor - 1;
        break;
      }
    }
    end = trimPythonEnd(lines, end, signatureEnd);
    symbols.push(symbolFromLines(
      lines, match[4], match[3] === "class" ? "class" : "function",
      line, end, "python", signatureEnd
    ));
  }

  // A def is a method only when its nearest lexical parent is a class. Nested
  // functions inside a method correctly remain functions.
  for (const symbol of symbols) {
    if (symbol.kind !== "function") continue;
    const parents = symbols.filter((candidate) =>
      candidate.declarationLine < symbol.declarationLine &&
      candidate.endLine - 1 >= symbol.declarationLine &&
      candidate.declarationIndent < symbol.declarationIndent
    ).sort((a, b) => b.declarationIndent - a.declarationIndent);
    if (parents[0]?.kind === "class") symbol.kind = "method";
  }
  return deduplicate(symbols);
}

function joinedSignature(masked: string[], line: number, count = 40): string {
  return masked.slice(line, Math.min(masked.length, line + count)).join("\n");
}

function extractGo(lines: string[]): MutableSymbol[] {
  const masked = maskCStyle(lines, "go");
  const symbols: MutableSymbol[] = [];
  for (let line = 0; line < masked.length; line++) {
    if (/^\s*func\b/.test(masked[line])) {
      const signature = joinedSignature(masked, line);
      const match = signature.match(/^\s*func\s*(?:\([\s\S]*?\)\s*)?([A-Za-z_]\w*)\s*(?:\[|\()/);
      if (match) {
        const receiver = /^\s*func\s*\(/.test(signature);
        const span = blockOrStatementEnd(masked, line);
        symbols.push(symbolFromLines(lines, match[1], receiver ? "method" : "function", line, span.end, "go", span.body));
      }
      continue;
    }
    if (!/^\s*type\b/.test(masked[line])) continue;
    const type = joinedSignature(masked, line, 20).match(/^\s*type\s+([A-Za-z_]\w*)\s*(?:\[[\s\S]*?\]\s*)?(struct|interface|=)?\b/);
    if (type) {
      const kind = type[2] === "struct" ? "struct" : type[2] === "interface" ? "interface" : "type";
      const span = blockOrStatementEnd(masked, line);
      symbols.push(symbolFromLines(lines, type[1], kind, line, span.end, "go", span.body));
    }
  }
  return deduplicate(symbols);
}

function rustImplName(signature: string): string {
  let value = signature.replace(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl\s*/, "");
  if (value.startsWith("<")) {
    let depth = 0;
    for (let index = 0; index < value.length; index++) {
      if (value[index] === "<") depth++;
      else if (value[index] === ">" && --depth === 0) {
        value = value.slice(index + 1).trimStart();
        break;
      }
    }
  }
  value = value.slice(0, value.indexOf("{") >= 0 ? value.indexOf("{") : value.length);
  value = value.replace(/\s+where[\s\S]*$/, "").replace(/\s+/g, " ").trim();
  return value || "impl";
}

function extractRust(lines: string[]): MutableSymbol[] {
  const masked = maskCStyle(lines, "rust");
  const symbols: MutableSymbol[] = [];
  const containers: MutableSymbol[] = [];
  for (let line = 0; line < masked.length; line++) {
    const source = masked[line];
    let match = source.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:const|async|unsafe)\s+)*(?:extern(?:\s+"[^"]*")?\s+)?fn\s+([A-Za-z_]\w*)\b/);
    if (match) {
      const span = blockOrStatementEnd(masked, line);
      symbols.push(symbolFromLines(lines, match[1], "function", line, span.end, "rust", span.body));
      continue;
    }

    match = source.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|type)\s+([A-Za-z_]\w*)\b/);
    if (match) {
      const kind = match[1] === "mod" ? "module" : match[1] as SymbolKind;
      const span = blockOrStatementEnd(masked, line);
      const symbol = symbolFromLines(lines, match[2], kind, line, span.end, "rust", span.body);
      symbols.push(symbol);
      if (kind === "trait") containers.push(symbol);
      continue;
    }

    if (/^\s*(?:unsafe\s+)?impl(?:\s|<)/.test(source)) {
      const signature = joinedSignature(masked, line);
      const span = blockOrStatementEnd(masked, line);
      const symbol = symbolFromLines(lines, rustImplName(signature), "impl", line, span.end, "rust", span.body);
      symbols.push(symbol);
      containers.push(symbol);
      continue;
    }

    match = source.match(/^\s*macro_rules!\s*([A-Za-z_]\w*)/);
    if (match) {
      const span = blockOrStatementEnd(masked, line);
      symbols.push(symbolFromLines(lines, match[1], "macro", line, span.end, "rust", span.body));
      continue;
    }

    match = source.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?const\s+([A-Za-z_]\w*)\b/);
    if (match) {
      symbols.push(symbolFromLines(lines, match[1], "constant", line, statementEnd(masked, line), "rust"));
    }
  }

  for (const symbol of symbols) {
    if (symbol.kind !== "function") continue;
    const parent = containers.filter((candidate) =>
      candidate.declarationLine < symbol.declarationLine && candidate.endLine - 1 >= symbol.declarationLine
    ).sort((a, b) => b.declarationLine - a.declarationLine)[0];
    if (parent) symbol.kind = "method";
  }
  return deduplicate(symbols);
}

function deduplicate(symbols: MutableSymbol[]): MutableSymbol[] {
  const seen = new Set<string>();
  return symbols.filter((symbol) => {
    const key = `${symbol.declarationLine}:${symbol.kind}:${symbol.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.declarationLine - b.declarationLine || a.endLine - b.endLine);
}

function publicSymbol(symbol: MutableSymbol): SymbolInfo {
  return {
    name: symbol.name,
    kind: symbol.kind,
    startLine: symbol.startLine,
    endLine: symbol.endLine,
    content: symbol.content
  };
}

/** Extract declarations from a source file. Unknown file extensions return []. */
export function extractSymbols(content: string, filePath: string): SymbolInfo[] {
  const language = languageForPath(filePath);
  if (!language || !content) return [];
  const lines = content.split(/\r?\n/);
  const parsed = language === "typescript" ? extractTypeScript(lines)
    : language === "python" ? extractPython(lines)
      : language === "go" ? extractGo(lines)
        : extractRust(lines);
  return parsed.map(publicSymbol);
}

function searchableName(name: string): string {
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_\-.:/<>]+/g, " ").toLowerCase();
}

function relevance(symbol: SymbolInfo, terms: string[]): number {
  if (!terms.length) return 1;
  const name = searchableName(symbol.name);
  const content = symbol.content.toLowerCase();
  let score = 0;
  for (const rawTerm of terms) {
    const term = rawTerm.trim().toLowerCase();
    if (!term) continue;
    if (name === term) score += 80;
    else if (name.split(/\s+/).includes(term)) score += 45;
    else if (name.includes(term)) score += 24;
    if (symbol.kind.includes(term as SymbolKind)) score += 8;
    let cursor = 0;
    let hits = 0;
    while (hits < 12 && (cursor = content.indexOf(term, cursor)) >= 0) {
      hits++;
      cursor += Math.max(1, term.length);
    }
    score += hits * 2;
  }
  return score;
}

/**
 * Select non-overlapping, task-relevant declarations under a hard estimated
 * token budget. Returned symbols are in source order for a coherent context.
 */
export function selectRelevantSymbols(
  content: string,
  filePath: string,
  terms: string[],
  maxTokens: number
): SelectedSymbols {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return { content: "", symbols: [] };
  const extracted = extractSymbols(content, filePath);
  const implementations = new Set(extracted.filter((symbol) => /\{[\s\S]*\}/.test(symbol.content))
    .map((symbol) => `${symbol.kind}:${symbol.name}`));
  const ranked = extracted
    .filter((symbol) => !implementations.has(`${symbol.kind}:${symbol.name}`) || /\{[\s\S]*\}/.test(symbol.content))
    .map((symbol) => ({ symbol, score: relevance(symbol, terms) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || Number(/\{[\s\S]*\}/.test(b.symbol.content)) - Number(/\{[\s\S]*\}/.test(a.symbol.content))
      || estimateTokens(a.symbol.content) - estimateTokens(b.symbol.content) || a.symbol.startLine - b.symbol.startLine);

  const selected: SymbolInfo[] = [];
  let rendered = "";
  for (const { symbol } of ranked) {
    // Parent types already contain their methods; including both wastes budget.
    if (selected.some((item) =>
      (symbol.startLine >= item.startLine && symbol.endLine <= item.endLine) ||
      (item.startLine >= symbol.startLine && item.endLine <= symbol.endLine)
    )) continue;
    const renderedSymbol = `[lines ${symbol.startLine}-${symbol.endLine}]\n${symbol.content}`;
    const next = rendered ? `${rendered}\n\n// … omitted unrelated declarations …\n\n${renderedSymbol}` : renderedSymbol;
    if (estimateTokens(next) > maxTokens) continue;
    selected.push(symbol);
    rendered = next;
  }

  selected.sort((a, b) => a.startLine - b.startLine);
  const sourceOrdered = selected.map((symbol, index) =>
    `${index ? "// … omitted unrelated declarations …\n\n" : ""}[lines ${symbol.startLine}-${symbol.endLine}]\n${symbol.content}`
  ).join("\n\n");
  return { content: sourceOrdered, symbols: selected };
}
