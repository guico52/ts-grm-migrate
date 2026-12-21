import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { ownership } from './ownership.js';
import { createRuntime } from './runtime.js';
import type { Column, Schema, Table } from './schema/model.js';
import { checksumOf, DEFAULT_HISTORY_TABLE } from './store.js';

function identifier(input: string, upper = false) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(input)) throw diagnostic('flow_pull_1', input);
  const value = input.toLowerCase().replace(/_+(\w)/g, (_, ch: string) => ch.toUpperCase());
  return upper ? value[0]!.toUpperCase() + value.slice(1) : value;
}
function scalar(c: Column) {
  if (c.generated) throw diagnostic('native_unsupported', c.name);
  const t = c.type.toLowerCase();
  if (/^(integer|int|int4|number\(10\))$/.test(t)) return 'i32()';
  if (/^(bigint|int8|number\(19\))$/.test(t)) return 'i64()';
  if (/^smallint$/.test(t)) return 'i16()';
  if (/^(bool|boolean)$/.test(t)) return 'bool()';
  if (t === 'text') return 'text()';
  if (/^(real|float4)$/.test(t)) return 'f32()';
  if (/^(double precision|float8|double)$/.test(t)) return 'f64()';
  if (/^(datetime|timestamp|timestamp without time zone|datetime2)$/.test(t)) return 'dt()';
  const str = t.match(/^n?varchar2?\((\d+)\)$/);
  if (str) return `str(${str[1]})`;
  const num = t.match(/^(?:numeric|decimal|number)\((\d+),\s*(\d+)\)$/);
  if (num) return `num(${num[1]}, ${num[2]})`;
  throw diagnostic('flow_pull_2', c.name, c.type);
}
const pk = (t: Table) => t.constraints.find((c) => c.kind === 'PRIMARY_KEY')?.columns;
const refs = (t: Table) => t.constraints.filter((c) => c.kind === 'FOREIGN_KEY');
export function renderModels(schema: Schema, names: Readonly<Record<string, string>> = {}) {
  const warnings: string[] = [];
  const tables = new Map(schema.tables.map((t) => [t.name, t]));
  const symbols = new Map<string, string>();
  const links = new Set<string>();
  const fields = new Map<string, string[]>();
  const symbol = (name: string) => symbols.get(name)!;
  for (const t of schema.tables) {
    const name = Object.hasOwn(names, t.name) ? names[t.name]! : identifier(t.name, true);
    if (!/^[A-Z][A-Za-z0-9]*$/.test(name) || [...symbols.values()].includes(name))
      throw diagnostic('flow_pull_3', name);
    symbols.set(t.name, name);
    fields.set(t.name, []);
  }
  for (const t of schema.tables) {
    const [a, b] = refs(t);
    const key = pk(t);
    if (
      a &&
      b &&
      refs(t).length === 2 &&
      t.columns.length === 2 &&
      key?.length === 2 &&
      a.columns.length === 1 &&
      b.columns.length === 1 &&
      a.columns[0] !== b.columns[0] &&
      a.referencedTable !== b.referencedTable &&
      [a, b].every((f) => {
        const parent = tables.get(f.referencedTable);
        return (
          parent &&
          pk(parent)?.length === 1 &&
          f.referencedColumns.length === 1 &&
          f.referencedColumns[0] === pk(parent)?.[0] &&
          key.includes(f.columns[0]!) &&
          !f.deferrable
        );
      })
    ) {
      const [left, right] = key[0] === a.columns[0] ? [a, b] : [b, a];
      const prop = identifier(t.name);
      if (
        prop === 'constructor' ||
        fields.get(left.referencedTable)!.some((p) => p.startsWith(`${prop} =`))
      )
        throw diagnostic('flow_pull_6', left.referencedTable, prop);
      fields
        .get(left.referencedTable)!
        .push(
          `${prop} = prop.m2m(${symbol(right.referencedTable)}).joinTable(${JSON.stringify({ name: t.name, joinThisColumns: left.columns, joinTargetColumns: right.columns })});`,
        );
      links.add(t.name);
      warnings.push(`Review inferred join table ${t.name} and its cascade rules.`);
    }
  }
  const lines = ["import { model, prop } from '@ts-grm/core';", ''];
  for (const t of schema.tables) {
    if (links.has(t.name)) continue;
    const key = pk(t);
    if (key?.length !== 1) throw diagnostic('flow_pull_4', t.name);
    const props = fields.get(t.name)!;
    const mapped = new Map<string, string>();
    for (const c of t.columns) {
      const fk = refs(t).filter((f) => f.columns.includes(c.name));
      let field = identifier(c.name),
        value: string;
      if (fk.length) {
        const ref = fk[0]!;
        const parent = tables.get(ref.referencedTable);
        if (
          fk.length !== 1 ||
          !parent ||
          links.has(parent.name) ||
          ref.columns.length !== 1 ||
          ref.deferrable ||
          ref.referencedColumns.length !== 1 ||
          ref.referencedColumns[0] !== pk(parent)?.[0] ||
          key.includes(c.name) ||
          !['NO_ACTION', 'CASCADE', 'SET_NULL'].includes(ref.onDelete)
        )
          throw diagnostic('flow_pull_5', t.name, c.name, ref.referencedTable);
        field = field.replace(/Id$/, '') || field;
        value = `m2o(${symbol(parent.name)}).joinColumns(${JSON.stringify({ columns: ref.columns, cascade: ref.cascade })})`;
      } else value = scalar(c);
      if (field === 'constructor' || props.some((p) => p.startsWith(`${field} =`)))
        throw diagnostic('flow_pull_6', t.name, field);
      mapped.set(c.name, field);
      props.push(`${field} = prop.${value}${c.nullable ? '.nullable()' : ''};`);
      if (c.autoIncrement || c.default !== undefined || c.comment)
        warnings.push(`Review default, identity or comment on ${t.name}.${c.name}.`);
    }
    if (t.indexes.length || t.constraints.some((c) => c.kind === 'CHECK'))
      warnings.push(`Review indexes and CHECK constraints on ${t.name}.`);
    const unique = t.constraints
      .filter((c) => c.kind === 'UNIQUE')
      .map((c) => `.unique(${c.columns.map((n) => JSON.stringify(mapped.get(n))).join(', ')})`)
      .join('');
    lines.push(
      `export const ${symbol(t.name)} = model(${JSON.stringify(symbol(t.name))}, ${JSON.stringify(mapped.get(key[0]!))}, class {`,
      ...props.map((f) => `  ${f}`),
      `}, ctx => ctx.table(${JSON.stringify(t.name)})${unique});`,
      '',
    );
  }
  return { source: lines.join('\n'), warnings };
}

async function mergeSource(local: string, base: string, incoming: string) {
  if (local === base) return incoming;
  if (incoming === base || local === incoming) return local;
  const temp = await mkdtemp(path.join(tmpdir(), 'tgm-merge-'));
  try {
    const files = ['local', 'base', 'incoming'].map((name) => path.join(temp, name));
    await Promise.all([local, base, incoming].map((text, i) => writeFile(files[i]!, text)));
    const { stdout } = await promisify(execFile)('git', ['merge-file', '-p', ...files], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).catch(() => {
      throw diagnostic('flow_pull_11');
    });
    return stdout;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function pull(
  config: MigrateConfig,
  cwd: string,
  flags: ReadonlyMap<string, string | true>,
  log: (s: string) => void,
  report?: import('./cli/json.js').Report,
) {
  const strategy = flags.get('strategy');
  if (
    (strategy !== undefined && (strategy !== 'ast' || !flags.has('merge'))) ||
    (flags.has('split') && strategy !== 'ast')
  )
    throw diagnostic('flow_pull_10');
  const selection = flags.get('tables');
  const schema = flags.get('schema') ?? config.schema;
  const output = flags.get('out');
  if (
    output === true ||
    (output !== undefined && !output.trim()) ||
    ((flags.has('write') || flags.has('merge')) && !output)
  )
    throw diagnostic('flow_pull_10');
  if (selection === true || schema === true || schema?.trim() === '')
    throw diagnostic('flow_pull_7');
  const runtime = await createRuntime({ ...config, schema }, cwd, { readOnly: true });
  try {
    const incoming: [string, string][] = [];
    const requested = selection?.split(',').map((x) => x.trim());
    const all = await runtime.introspector.introspect({
      includeTables: requested ? new Set(requested) : undefined,
      excludeTables: [...(ownership(config) ?? []), DEFAULT_HISTORY_TABLE],
      onExcludedReference: (a, b) => incoming.push([a, b]),
    });
    if (requested)
      for (const name of requested)
        if (!all.tables.some((t) => t.name === name)) throw diagnostic('flow_pull_8', name);
    const tables = all.tables.filter((t) => !requested || requested.includes(t.name));
    if (!tables.length) throw diagnostic('flow_pull_9');
    const selected = new Set(tables.map((t) => t.name));
    const crossings = incoming.filter(([, b]) => selected.has(b));
    for (const t of tables)
      for (const fk of refs(t))
        if (!selected.has(fk.referencedTable)) crossings.push([t.name, fk.referencedTable]);
    for (const [a, b] of crossings) log(`REVIEW ${a} → ${b}`);
    const { warnings, source } = renderModels({ tables }, config.modelNames);
    report?.({
      summary: {
        tables: [...selected],
        warnings: warnings.length + crossings.length,
        checksum: checksumOf(source),
        written: false,
      },
    });
    for (const item of warnings) log(`REVIEW ${item}`);
    if (!output) {
      log(source);
      return 0;
    }
    const dest = path.resolve(cwd, output);
    if (strategy === 'ast') {
      const { writeModels } = await import('./model-merge.js');
      const changed = await writeModels(dest, source, flags.has('split'), flags.has('write'), log);
      report?.({ summary: { changed, written: flags.has('write') && !!changed.length } });
      return 0;
    }
    const baseFile = (hash: string) => path.join(path.dirname(dest), '.tgm-bases', `${hash}.txt`);
    const header = `// tgm-generated ${checksumOf(source)}\n`;
    let content = header + source;
    const old = await readFile(dest, 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (old !== undefined) {
      const first = old.indexOf('\n');
      const digest = old.slice(0, first).match(/^\/\/ tgm-generated ([a-f0-9]{64})$/)?.[1];
      if (!digest || first < 0) throw diagnostic('flow_pull_11');
      const local = old.slice(first + 1);
      if (checksumOf(local) !== digest) {
        if (!flags.has('merge')) throw diagnostic('flow_pull_11');
        const base = await readFile(baseFile(digest), 'utf8').catch(() => {
          throw diagnostic('flow_pull_11');
        });
        if (checksumOf(base) !== digest) throw diagnostic('flow_pull_11');
        content = header + (await mergeSource(local, base, source));
      }
    }
    if (flags.has('merge') && flags.has('write')) {
      const file = baseFile(checksumOf(source));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, source, { flag: 'wx' }).catch(async (e) => {
        if (e.code !== 'EEXIST' || (await readFile(file, 'utf8')) !== source)
          throw diagnostic('flow_pull_11');
      });
    }
    if (old === content) {
      log('No changes.');
      return 0;
    }
    if (old !== undefined) {
      log(
        old
          .split('\n')
          .map((l) => `- ${l}`)
          .join('\n'),
      );
    }
    log(
      content
        .split('\n')
        .map((l) => `+ ${l}`)
        .join('\n'),
    );
    if (!flags.has('write')) return 0;
    await mkdir(path.dirname(dest), { recursive: true });
    const tmp = await mkdtemp(path.join(path.dirname(dest), '.tgm-pull-'));
    try {
      const file = path.join(tmp, 'model');
      await writeFile(file, content);
      if (old === undefined) await link(file, dest);
      else {
        if ((await readFile(dest, 'utf8')) !== old) throw diagnostic('flow_pull_12');
        await import('node:fs/promises').then((fs) => fs.rename(file, dest));
      }
      report?.({ summary: { written: true } });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    return 0;
  } finally {
    await runtime.close();
  }
}
