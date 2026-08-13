declare module "node:fs/promises" { const value: any; export = value; }
declare module "node:path" { const value: any; export = value; }
declare module "node:process" { const value: any; export = value; }
declare module "node:url" { export function fileURLToPath(value: string): string; }
declare const Buffer: { byteLength(value: string, encoding?: string): number };
