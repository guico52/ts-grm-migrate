/**
 * DDL 子路径必须保持框架无关：从 `src/ddl-entry.ts` / `dist/ddl-entry.mjs`
 * 出发的模块图里不能出现 Node 内建模块、`@ts-grm/*` 或 `proper-lockfile`；
 * 图内源码也不能引用 `Buffer` / `process` 这类 Node 全局。
 *
 * 这条测试是拆分的护栏：任何人不小心在 DDL 层引入 Node 依赖或上游运行时，
 * 都会在本地测试里失败，而不是等到浏览器打包时才暴露。
 *
 * 构建产物检查要求先执行 `yarn build`（`yarn check` 的顺序已保证）；
 * 缺失时直接失败，避免“没有 dist 就自动通过”的假阳性。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(new URL('..', import.meta.url).pathname);

/** Node 内建模块的裸名（`node:` 前缀由单独规则覆盖）。 */
const NODE_BUILTINS = new Set([
  'assert',
  'buffer',
  'child_process',
  'cluster',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'fs/promises',
  'http',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'stream',
  'stream/promises',
  'string_decoder',
  'timers',
  'timers/promises',
  'tls',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
]);

const FORBIDDEN_PACKAGES = [/^@ts-grm\//, /^proper-lockfile(?:\/|$)/];

function forbidden(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  if (NODE_BUILTINS.has(specifier)) return true;
  return FORBIDDEN_PACKAGES.some((pattern) => pattern.test(specifier));
}

/**
 * 提取模块说明符，覆盖：
 * - `import ... from 'x'` / `export ... from 'x'`
 * - `import 'x'`（副作用导入）
 * - `import('x')`（动态导入）
 * - `require('x')`
 *
 * `import type` / `export type` 会被 ESM 擦除，不进入运行时图；
 * 类型层面的检查由 `dist/ddl-entry.d.mts` 的用例单独负责。
 */
function specifiers(source: string): Array<string> {
  const result: Array<string> = [];
  const pattern =
    /(?:^|[\n;])\s*(import|export)\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]|(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]|(?:^|[^\w$.])(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    if (match[5] != null) {
      result.push(match[5]);
      continue;
    }
    if (match[4] != null) {
      result.push(match[4]);
      continue;
    }
    // import type / export type 只影响类型，不进入运行时依赖图
    if (/^type\s/.test((match[2] ?? '').trim())) continue;
    if (match[3] != null) result.push(match[3]);
  }
  return result;
}

/** 粗粒度去掉注释，避免注释里出现 `process` / `Buffer` 造成误报。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function resolveSource(specifier: string, from: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const target = path.resolve(path.dirname(from), specifier).replace(/\.js$/, '.ts');
  return existsSync(target) ? target : undefined;
}

function resolveDist(specifier: string, from: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const target = path.resolve(path.dirname(from), specifier);
  return existsSync(target) ? target : undefined;
}

/** `.d.mts` 里引用的是 chunk 的 `.mjs` 名，对应声明文件是 `.d.mts`。 */
function resolveDistDeclaration(specifier: string, from: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(from), specifier);
  for (const candidate of [base, base.replace(/\.mjs$/, '.d.mts'), `${base}.d.mts`]) {
    if (existsSync(candidate) && candidate.endsWith('.d.mts')) return candidate;
  }
  return undefined;
}

function collectGraph(
  entry: string,
  resolve: (specifier: string, from: string) => string | undefined,
) {
  const visited = new Set<string>();
  const external = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (visited.has(file) || visited.size > 300) continue;
    visited.add(file);
    const source = readFileSync(file, 'utf8');
    for (const specifier of specifiers(source)) {
      const resolved = resolve(specifier, file);
      if (resolved != null) queue.push(resolved);
      else if (!specifier.startsWith('.')) external.add(specifier);
    }
  }
  return { visited, external };
}

describe('DDL 子路径的模块图隔离', () => {
  it('specifiers 覆盖静态、副作用、动态 import 与 require', () => {
    const source = [
      "import { a } from 'one';",
      "import 'two';",
      "export { b } from 'three';",
      "import type { T } from 'type-only';",
      "const four = await import('four');",
      "const five = require('five');",
    ].join('\n');
    expect(specifiers(source)).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('源码图不依赖 Node 内建模块 / @ts-grm/* / proper-lockfile', () => {
    const { external, visited } = collectGraph(path.join(root, 'src/ddl-entry.ts'), resolveSource);
    expect(visited.size).toBeGreaterThan(3);
    expect([...external].filter(forbidden)).toEqual([]);

    for (const file of visited) {
      const source = stripComments(readFileSync(file, 'utf8'));
      expect(source, `${file} must not reference the Buffer global`).not.toMatch(/\bBuffer\b/);
      expect(source, `${file} must not reference the process global`).not.toMatch(/\bprocess\b/);
    }
  });

  it('构建产物图同样干净（必须先 build）', () => {
    const entry = path.join(root, 'dist/ddl-entry.mjs');
    if (!existsSync(entry)) {
      throw new Error('dist/ddl-entry.mjs is missing; run `yarn build` before this test');
    }
    const { external, visited } = collectGraph(entry, resolveDist);
    expect(visited.size).toBeGreaterThan(0);
    expect([...external].filter(forbidden)).toEqual([]);

    for (const file of visited) {
      const source = stripComments(readFileSync(file, 'utf8'));
      expect(source, `${file} must not reference the Buffer global`).not.toMatch(/\bBuffer\b/);
      expect(source, `${file} must not reference the process global`).not.toMatch(/\bprocess\b/);
    }
  });

  it('发布声明文件不引用 @ts-grm/* 或 Node 类型', () => {
    const entry = path.join(root, 'dist/ddl-entry.d.mts');
    if (!existsSync(entry)) {
      throw new Error('dist/ddl-entry.d.mts is missing; run `yarn build` before this test');
    }
    const { external, visited } = collectGraph(entry, resolveDistDeclaration);
    expect(visited.size).toBeGreaterThan(0);
    expect([...external].filter(forbidden)).toEqual([]);

    for (const file of visited) {
      const source = readFileSync(file, 'utf8');
      expect(source, `${file} must not reference @ts-grm/*`).not.toMatch(/from\s*["']@ts-grm\//);
      expect(source, `${file} must not reference node:*`).not.toMatch(/from\s*["']node:/);
    }
  });
});
