import assert from "node:assert/strict";
import test from "node:test";
import { extractSymbols, selectRelevantSymbols } from "../dist/symbols.js";

function byName(symbols, name) {
  const symbol = symbols.find((candidate) => candidate.name === name);
  assert.ok(symbol, `expected symbol ${name}; got ${symbols.map((item) => item.name).join(", ")}`);
  return symbol;
}

test("extracts TypeScript classes, methods, functions, docs, and decorators", () => {
  const source = [
    "// Billing entry point.",
    "@registered({",
    "  role: 'billing',",
    "})",
    "export class BillingService {",
    "  private braces = /[{}]/;",
    "  /** Charge an invoice. */",
    "  async charge(",
    "    invoiceId: string,",
    "  ): Promise<string> {",
    "    return `paid:${invoiceId}`;",
    "  }",
    "}",
    "",
    "// Normalize before charging.",
    "export const normalizeInvoice = (",
    "  value: string,",
    ") => {",
    "  return value.trim();",
    "};",
    "// function commentedOut() {}",
    "const text = 'class Fake {}';"
  ].join("\n");

  const symbols = extractSymbols(source, "billing.ts");
  const service = byName(symbols, "BillingService");
  const charge = byName(symbols, "charge");
  const normalize = byName(symbols, "normalizeInvoice");

  assert.equal(service.kind, "class");
  assert.equal(service.startLine, 1);
  assert.equal(service.endLine, 13);
  assert.match(service.content, /@registered/);
  assert.equal(charge.kind, "method");
  assert.equal(charge.startLine, 7);
  assert.equal(charge.endLine, 12);
  assert.equal(normalize.kind, "function");
  assert.equal(normalize.startLine, 15);
  assert.equal(normalize.endLine, 20);
  assert.ok(!symbols.some((symbol) => symbol.name === "commentedOut" || symbol.name === "Fake"));
});

test("handles TypeScript multi-line signatures with object return types", () => {
  const source = [
    "export function loadUser(",
    "  id: string,",
    "): { id: string; active: boolean } {",
    "  return { id, active: true };",
    "}",
    "",
    "export interface User {",
    "  id: string;",
    "}"
  ].join("\n");
  const symbols = extractSymbols(source, "users.ts");
  const load = byName(symbols, "loadUser");
  assert.equal(load.endLine, 5);
  assert.match(load.content, /return \{ id, active: true \}/);
  assert.equal(byName(symbols, "User").kind, "interface");
});

test("keeps complete TypeScript union types and union-returning function bodies", () => {
  const source = [
    "export type Result = { ok: true } | { ok: false };",
    "export function result(): { ok: true } | { ok: false } {",
    "  return { ok: true };",
    "}"
  ].join("\n");
  const symbols = extractSymbols(source, "result.ts");
  assert.match(byName(symbols, "Result").content, /ok: false/);
  assert.match(byName(symbols, "result").content, /return \{ ok: true \}/);
});

test("prefers a TypeScript overload implementation and annotates source gaps", () => {
  const source = [
    "export function lookup(id: string): string;",
    "export function lookup(id: number): string;",
    "export function lookup(id: string | number): string {",
    "  return String(id);",
    "}",
    "export function lookupCache() { return 'cache'; }"
  ].join("\n");
  const selected = selectRelevantSymbols(source, "lookup.ts", ["lookup"], 100);
  assert.match(selected.content, /return String/);
  assert.doesNotMatch(selected.content, /id: string\): string;/);
  assert.match(selected.content, /\[lines 3-5\]/);
});

test("extracts decorated Python classes, methods, nested functions, and multiline signatures", () => {
  const source = [
    "# Public API.",
    "@registry.register(",
    "    name='payments',",
    ")",
    "class PaymentService:",
    "    \"\"\"A docstring with def fake(): inside.\"\"\"",
    "",
    "    @audit(",
    "        event='refund',",
    "    )",
    "    async def refund(",
    "        self,",
    "        payment_id: str,",
    "    ) -> dict[str, str]:",
    "        # def not_a_symbol(): pass",
    "        def normalize(value: str) -> str:",
    "            return value.strip()",
    "        return {'id': normalize(payment_id)}",
    "",
    "def healthcheck() -> bool:",
    "    return True"
  ].join("\n");

  const symbols = extractSymbols(source, "payments.py");
  const payment = byName(symbols, "PaymentService");
  const refund = byName(symbols, "refund");
  const normalize = byName(symbols, "normalize");
  const healthcheck = byName(symbols, "healthcheck");

  assert.equal(payment.kind, "class");
  assert.equal(payment.startLine, 1);
  assert.equal(payment.endLine, 18);
  assert.equal(refund.kind, "method");
  assert.equal(refund.startLine, 8);
  assert.equal(refund.endLine, 18);
  assert.equal(normalize.kind, "function");
  // A directly preceding comment is intentionally retained as symbol context.
  assert.equal(normalize.startLine, 15);
  assert.equal(normalize.endLine, 17);
  assert.equal(healthcheck.kind, "function");
  assert.equal(healthcheck.startLine, 20);
  assert.ok(!symbols.some((symbol) => symbol.name === "fake" || symbol.name === "not_a_symbol"));
});

test("extracts Go functions, receiver methods, and named types", () => {
  const source = [
    "package billing",
    "",
    "// Invoice is persisted after payment.",
    "type Invoice struct {",
    "\tID string",
    "}",
    "",
    "// Charge submits an invoice.",
    "func (service *Service) Charge(",
    "\tctx context.Context,",
    "\tinvoice Invoice,",
    ") (Receipt, error) {",
    "\ttext := \"} does not close the function\"",
    "\treturn service.gateway.Send(ctx, invoice)",
    "}",
    "",
    "func Healthy() bool { return true }",
    "// func Ghost() {}"
  ].join("\n");

  const symbols = extractSymbols(source, "billing.go");
  const invoice = byName(symbols, "Invoice");
  const charge = byName(symbols, "Charge");
  const healthy = byName(symbols, "Healthy");
  assert.equal(invoice.kind, "struct");
  assert.equal(invoice.startLine, 3);
  assert.equal(invoice.endLine, 6);
  assert.equal(charge.kind, "method");
  assert.equal(charge.startLine, 8);
  assert.equal(charge.endLine, 15);
  assert.equal(healthy.kind, "function");
  assert.ok(!symbols.some((symbol) => symbol.name === "Ghost"));
});

test("extracts Rust attributes, traits, generic impls, methods, and macros", () => {
  const source = [
    "/// A repository contract.",
    "pub trait Repository {",
    "    fn find(&self, id: &str) -> Option<String>;",
    "}",
    "",
    "#[cfg_attr(",
    "    test, derive(Debug)",
    ")]",
    "pub struct Store<'a> {",
    "    prefix: &'a str,",
    "}",
    "",
    "impl<'a> Repository for Store<'a> {",
    "    /// Finds a value.",
    "    fn find(",
    "        &self,",
    "        id: &str,",
    "    ) -> Option<String> {",
    "        let raw = r#\"not a brace: }\"#;",
    "        Some(format!(\"{}{}\", self.prefix, id))",
    "    }",
    "}",
    "",
    "macro_rules! trace_read {",
    "    ($value:expr) => { println!(\"{}\", $value) };",
    "}",
    "// fn ghost() {}"
  ].join("\n");

  const symbols = extractSymbols(source, "repository.rs");
  const trait = byName(symbols, "Repository");
  const store = byName(symbols, "Store");
  const implementation = symbols.find((symbol) => symbol.kind === "impl");
  const methods = symbols.filter((symbol) => symbol.name === "find");
  const macro = byName(symbols, "trace_read");

  assert.equal(trait.kind, "trait");
  assert.equal(trait.startLine, 1);
  assert.equal(store.kind, "struct");
  assert.equal(store.startLine, 6);
  assert.ok(implementation);
  assert.match(implementation.name, /Repository for Store/);
  assert.ok(methods.every((symbol) => symbol.kind === "method"));
  assert.equal(methods.at(-1).endLine, 21);
  assert.equal(macro.kind, "macro");
  assert.ok(!symbols.some((symbol) => symbol.name === "ghost"));
});

test("selects relevant non-overlapping symbols under a hard token budget", () => {
  const source = [
    "export class AvatarService {",
    "  resizeAvatar() { return 'small'; }",
    "}",
    "",
    "export function refundPayment(invoiceId: string) {",
    "  return invoiceId + ':refunded';",
    "}",
    "",
    "export function calculateTax(country: string) {",
    "  return country === 'AU' ? 10 : 0;",
    "}"
  ].join("\n");

  const result = selectRelevantSymbols(source, "services.ts", ["refund", "payment"], 100);
  assert.deepEqual(result.symbols.map((symbol) => symbol.name), ["refundPayment"]);
  assert.match(result.content, /refunded/);
  assert.doesNotMatch(result.content, /resizeAvatar|calculateTax/);
  assert.ok(Math.ceil(result.content.length / 4) <= 100);

  const tiny = selectRelevantSymbols(source, "services.ts", ["refund"], 1);
  assert.deepEqual(tiny, { content: "", symbols: [] });
});

test("returns no symbols for unsupported file types or comment-only sources", () => {
  assert.deepEqual(extractSymbols("function visible() {}", "notes.md"), []);
  assert.deepEqual(extractSymbols("// function hidden() {}", "only-comments.js"), []);
});
