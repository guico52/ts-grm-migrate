import { ancestry, historyState } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import type { Schema, Table } from './schema/model.js';
import type { MigrationFile } from './store.js';

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function choose<T>(base: T, values: T[]): T {
  const changes = values.filter((v) => !equal(v, base));
  if (changes.some((v) => !equal(v, changes[0]))) throw diagnostic('dag_conflict');
  return changes.length ? changes[0]! : base;
}
function named<T extends { name: string }>(
  base: readonly T[],
  branches: (readonly T[])[],
  merge?: (before: T, versions: T[]) => T,
) {
  const map = (items: readonly T[]) => new Map(items.map((item) => [item.name, item]));
  const origin = map(base),
    views = branches.map(map);
  const result: T[] = [];
  for (const key of new Set([origin, ...views].flatMap((m) => [...m.keys()]))) {
    const old = origin.get(key),
      variants = views.map((v) => v.get(key));
    const value =
      merge && old && variants.every((x): x is T => x !== undefined)
        ? merge(old, variants)
        : choose(old, variants);
    if (value) result.push(value);
  }
  return result;
}
function mergeTable(base: Table, views: Table[]): Table {
  const attributes = ({ columns, indexes, constraints, ...rest }: Table) => rest;
  const columns = named(
    base.columns,
    views.map((t) => t.columns),
  ).map((c, i) => ({ ...c, ordinal: i + 1 }));
  const indexes = named(
    base.indexes,
    views.map((t) => t.indexes),
  );
  const constraints = choose(
    base.constraints,
    views.map((t) => t.constraints),
  );
  const names = new Set(columns.map((c) => c.name));
  for (const item of [...indexes, ...constraints])
    if ('columns' in item && item.columns.some((c) => !names.has(c)))
      throw diagnostic('dag_conflict');
  return { ...choose(attributes(base), views.map(attributes)), columns, indexes, constraints };
}
export function stateSnapshot(
  files: readonly MigrationFile[],
  points: ReadonlyMap<string, Schema>,
  ids: readonly string[],
): Schema | undefined {
  const { parents, heads } = historyState(files, ids);
  if (!heads.length) return { tables: [] };
  if (heads.length === 1) return points.get(heads[0]!);
  const views = heads.map((h) => points.get(h));
  if (!views.every((t): t is Schema => !!t)) return undefined;
  const paths = heads.map((h) => ancestry(parents, [h]));
  const common = [...paths[0]!].filter((id) => paths.every((s) => s.has(id)));
  const bases = historyState(files, common).heads;
  if (bases.length > 1) throw diagnostic('dag_conflict');
  const base = bases.length ? points.get(bases[0]!) : { tables: [] };
  if (!base) throw diagnostic('dag_conflict');
  const tables = named(
    base.tables,
    views.map((v) => v.tables),
    mergeTable,
  );
  for (const t of tables)
    for (const c of t.constraints)
      if (c.kind === 'FOREIGN_KEY') {
        const parent = tables.find((x) => x.name === c.referencedTable);
        if (
          !parent ||
          c.referencedColumns.some((k) => !parent.columns.some((col) => col.name === k))
        )
          throw diagnostic('dag_conflict');
      }
  return { tables };
}
