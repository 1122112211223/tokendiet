declare module "node:fs/promises" { const value: any; export = value; }
declare module "node:fs" { export const constants: any; }
declare module "node:path" { const value: any; export = value; }
declare module "node:process" { const value: any; export = value; }
declare module "node:url" { export function fileURLToPath(value: string): string; }
declare module "node:crypto" { const value: any; export = value; }
declare module "node:child_process" { export function execFile(...args: any[]): any; }
declare module "node:os" { const value: any; export = value; }
declare module "node:util" { export function promisify(value: any): any; }
declare const Buffer: { byteLength(value: string, encoding?: string): number; alloc(size: number): any };
