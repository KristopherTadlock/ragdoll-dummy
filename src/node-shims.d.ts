// Minimal declaration so vite.config.ts typechecks without @types/node.
declare module 'node:fs' {
  export function readFileSync(path: URL, encoding: string): string;
}
