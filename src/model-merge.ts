import { parse } from '@babel/parser';
import { DiagnosticAggregateError, diagnostic } from './diagnostics/error.js';

function fail(): never {
  throw diagnostic('flow_pull_11');
}
function models(text: string) {
  const result = new Map<
    string,
    {
      name: string;
      start: number;
      end: number;
      open: number;
      close: number;
      references: Set<string>;
      fields: Map<string, [number, number, number, number]>;
    }
  >();
  const ast = parse(text, { sourceType: 'module', plugins: ['typescript', 'decorators-legacy'] });
  for (const node of ast.program.body) {
    if (node.type !== 'ExportNamedDeclaration' || node.declaration?.type !== 'VariableDeclaration')
      continue;
    for (const decl of node.declaration.declarations) {
      const call = decl.init;
      if (
        call?.type !== 'CallExpression' ||
        call.callee.type !== 'Identifier' ||
        call.callee.name !== 'model'
      )
        continue;
      const cls = call.arguments[2],
        cb = call.arguments[3];
      if (
        decl.id.type !== 'Identifier' ||
        cls?.type !== 'ClassExpression' ||
        cb?.type !== 'ArrowFunctionExpression'
      )
        fail();
      let expr = cb.body;
      while (
        expr.type === 'CallExpression' &&
        expr.callee.type === 'MemberExpression' &&
        expr.callee.property.type === 'Identifier' &&
        expr.callee.property.name !== 'table'
      )
        expr = expr.callee.object;
      if (
        expr.type !== 'CallExpression' ||
        expr.callee.type !== 'MemberExpression' ||
        expr.callee.property.type !== 'Identifier' ||
        expr.callee.property.name !== 'table' ||
        expr.arguments[0]?.type !== 'StringLiteral'
      )
        fail();
      const table = expr.arguments[0].value;
      if (result.has(table)) fail();
      const fields = new Map<string, [number, number, number, number]>();
      const references = new Set<string>(),
        sources = new Set<string>();
      for (const member of cls.body.body) {
        if (member.type !== 'ClassProperty' || member.key.type !== 'Identifier' || !member.value)
          continue;
        if (fields.has(member.key.name)) fail();
        let value = member.value;
        let renamed = false;
        while (value.type === 'CallExpression' && value.callee.type === 'MemberExpression') {
          const { object, property } = value.callee;
          const arg = value.arguments[0];
          if (property.type === 'Identifier') {
            if (
              object.type === 'Identifier' &&
              object.name === 'prop' &&
              ['m2o', 'm2m'].includes(property.name)
            ) {
              if (arg?.type !== 'Identifier') fail();
              references.add(arg.name);
            }
            if (property.name === 'renameFrom') {
              if (renamed || value.arguments.length !== 1) fail();
              renamed = true;
              const column =
                arg?.type === 'ObjectExpression' && arg.properties.length === 1
                  ? arg.properties[0]
                  : undefined;
              const source =
                arg?.type === 'StringLiteral'
                  ? ['property', arg.value]
                  : column?.type === 'ObjectProperty' &&
                      column.key.type === 'Identifier' &&
                      column.key.name === 'column' &&
                      column.value.type === 'StringLiteral'
                    ? ['column', column.value.value]
                    : undefined;
              if (!source?.[1]?.trim() || sources.has(JSON.stringify(source))) fail();
              sources.add(JSON.stringify(source));
            }
          }
          value = object;
        }
        fields.set(member.key.name, [
          member.start!,
          member.end!,
          member.value.start!,
          member.value.end!,
        ]);
      }
      result.set(table, {
        name: decl.id.name,
        start: node.start!,
        end: node.end!,
        open: cls.body.start!,
        close: cls.body.end! - 1,
        fields,
        references,
      });
    }
  }
  return result;
}

export function mergeModels(local: string, base: string, incoming: string) {
  const current = models(local),
    before = models(base),
    after = models(incoming);
  const edits: [number, number, string][] = [];
  if (before.size !== after.size) fail();
  for (const [table, prev] of before) {
    const here = current.get(table),
      next = after.get(table);
    if (!here || !next || prev.name !== next.name || here.name !== prev.name) fail();
    const frame = (s: string, m: typeof prev) => s.slice(m.start, m.open) + s.slice(m.close, m.end);
    if (frame(base, prev) !== frame(incoming, next)) fail();
    for (const [key, range] of prev.fields) {
      const l = here.fields.get(key),
        n = next.fields.get(key);
      const old = base.slice(range[2], range[3]);
      if (n && incoming.slice(n[2], n[3]) === old) continue;
      if (!l || local.slice(l[2], l[3]) !== old) fail();
      if (!n) {
        if (local.slice(l[0], l[1]) !== base.slice(range[0], range[1])) fail();
        edits.push([l[0], l[1], '']);
      } else edits.push([l[2], l[3], incoming.slice(n[2], n[3])]);
    }
    const added = [];
    for (const [key, n] of next.fields) {
      if (prev.fields.has(key)) continue;
      if (here.fields.has(key)) fail();
      added.push(incoming.slice(n[0], n[1]));
    }
    if (added.length) edits.push([here.close, here.close, `\n  ${added.join('\n  ')}\n`]);
  }
  for (const [start, end, value] of edits.sort((a, b) => b[0] - a[0]))
    local = local.slice(0, start) + value + local.slice(end);
  const deps = (s: string) =>
    [...s.matchAll(/^import \{ \w+ \} from '\.\/\w+\.mts';$/gm)].map((m) => m[0]);
  const additions = deps(incoming).filter(
    (line) => !deps(base).includes(line) && !local.includes(line),
  );
  if (additions.length) local = `${additions.join('\n')}\n${local}`;
  models(local);
  return local;
}

export function splitModels(source: string) {
  const all = models(source);
  const files = new Map<string, string>();
  for (const model of all.values()) {
    const body = source.slice(model.start, model.end);
    const imports = ["import { model, prop } from '@ts-grm/core';"];
    for (const dep of all.values())
      if (dep !== model && model.references.has(dep.name))
        imports.push(`import { ${dep.name} } from './${dep.name}.mts';`);
    files.set(`${model.name}.mts`, `${imports.join('\n')}\n\n${body}\n`);
  }
  return files;
}

import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checksumOf } from './store.js';

export async function writeModels(
  dest: string,
  source: string,
  split: boolean,
  write: boolean,
  log: (s: string) => void,
) {
  const files = split ? splitModels(source) : new Map([[path.basename(dest), source]]);
  const dir = split ? dest : path.dirname(dest);
  const changes: {
    name: string;
    file: string;
    next: string;
    old: string | undefined;
    content: string;
    hash: string;
  }[] = [];
  const merged = new Map<string, Set<string>>();
  const bases = path.join(dir, '.tgm-bases');
  for (const [name, next] of files) {
    const file = path.join(dir, name);
    const existing = await lstat(file).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
    if (existing && !existing.isFile()) fail();
    const old = existing ? await readFile(file, 'utf8') : undefined;
    let body = next;
    if (old !== undefined) {
      const match = old.match(/^\/\/ tgm-generated ([a-f0-9]{64})\n/);
      if (!match) fail();
      const base = await readFile(path.join(bases, `${match[1]}.txt`), 'utf8');
      if (checksumOf(base) !== match[1]) fail();
      body = mergeModels(old.slice(match[0].length), base, next);
    }
    const expected = models(next);
    const actual = models(body);
    if (actual.size !== expected.size) fail();
    for (const [table, item] of actual) {
      if (expected.get(table)?.name !== item.name || merged.has(item.name)) fail();
      merged.set(item.name, item.references);
    }
    const hash = checksumOf(next);
    const content = `// tgm-generated ${hash}\n${body}`;
    if (content !== old) {
      changes.push({ name, file, next, old, content, hash });
      log(`+++ ${name}\n${content}`);
    }
  }
  for (const references of merged.values())
    for (const target of references) if (!merged.has(target)) fail();
  if (!write || !changes.length) return changes.map((c) => c.name);
  await mkdir(bases, { recursive: true });
  const staging = await mkdtemp(path.join(dir, '.tgm-pull-'));
  try {
    for (const c of changes) {
      const base = path.join(bases, `${c.hash}.txt`);
      await writeFile(base, c.next, { flag: 'wx' }).catch(async (e) => {
        if (e.code !== 'EEXIST' || (await readFile(base, 'utf8')) !== c.next) fail();
      });
      await writeFile(path.join(staging, c.name), c.content, { flag: 'wx' });
    }
    for (const c of changes)
      if (
        (await readFile(c.file, 'utf8').catch((e) => {
          if (e.code !== 'ENOENT') throw e;
          return undefined;
        })) !== c.old
      )
        fail();
    const published: typeof changes = [];
    try {
      for (const c of changes) {
        await rename(path.join(staging, c.name), c.file);
        published.push(c);
      }
    } catch (error) {
      const failures: unknown[] = [];
      for (const c of published.reverse()) {
        try {
          if ((await readFile(c.file, 'utf8')) !== c.content) fail();
          if (c.old === undefined) await rm(c.file);
          else {
            const temp = path.join(staging, c.name);
            await writeFile(temp, c.old, { flag: 'wx' });
            await rename(temp, c.file);
          }
        } catch (e) {
          failures.push(e);
        }
      }
      if (failures.length)
        throw new DiagnosticAggregateError([error, ...failures], 'flow_pull_11', []);
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return changes.map((c) => c.name);
}
