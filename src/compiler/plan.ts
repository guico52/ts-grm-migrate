import { quoteIdentifier as q } from '../ddl.js';
import type { AtomicOperation, ChangeResult } from '../protocol/apply.js';
import { type Catalog, type Member, resolveTable, type Table } from '../protocol/catalog.js';
import { canonical } from '../protocol/input.js';
import { type CompileDialect, Renderer, Scope, unsupported } from './render.js';

export interface DdlPlan {
  readonly dialect: CompileDialect;
  readonly statements: readonly string[];
  readonly warnings: readonly string[];
  /** Table and column removals, identified by atomic operation ID. */
  readonly drops: readonly { operationId: string; table: string; column?: string }[];
}
const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
function alterColumn(r: Renderer, t: Table, before: Member<'column'>, after: Member<'column'>) {
  const a = before.definition,
    b = after.definition;
  const prefix = `alter table ${r.qualified(t)} alter column ${q(after.name)} `;
  const sql: string[] = [];
  const changingType = r.type(a) !== r.type(b);
  if (
    !same('identity' in a ? a.identity : null, 'identity' in b ? b.identity : null) ||
    (changingType && 'identity' in a && a.identity)
  )
    unsupported('Changing identity columns');
  if (
    (a.type === 'enum' || b.type === 'enum') &&
    !same('values' in a ? a.values : null, 'values' in b ? b.values : null)
  )
    unsupported('Changing enum values');
  const defaultChanged =
    (a.default === undefined) !== (b.default === undefined) || !same(a.default, b.default);
  if (r.sqlite) {
    const { comment: _old, ...oldDef } = a,
      { comment: _new, ...newDef } = b;
    if (!same(oldDef, newDef)) unsupported(`SQLite column.alter requires rebuilding ${t.name}`);
  } else {
    if (changingType) {
      r.warnings.add('Column type conversions can fail or round existing values.');
      if (a.default !== undefined) sql.push(`${prefix}drop default`);
      sql.push(`${prefix}type ${r.type(b)}`);
    }
    if (b.default !== undefined && (changingType || defaultChanged))
      sql.push(`${prefix}set default ${r.literal(b.default)}`);
    if (!changingType && defaultChanged && b.default === undefined)
      sql.push(`${prefix}drop default`);
    if (!!a.nullable !== !!b.nullable) sql.push(`${prefix}${b.nullable ? 'drop' : 'set'} not null`);
  }
  if (a.comment !== b.comment) sql.push(...r.comments(t, after));
  return sql;
}

// A table.drop expands into a contiguous list of child removals followed by the owner.
// Emitting those child removals as separate ALTERs can drop the last column.
function ownedDrops(events: readonly AtomicOperation[]) {
  const skip = new Set<string>();
  for (const [i, e] of events.entries()) {
    if (e.op !== 'table.drop') continue;
    for (let j = i - 1; j >= 0; j--) {
      const { id, before, after } = events[j]!;
      if (after || !before || before.kind === 'table' || before.tableId !== e.target.id) break;
      skip.add(id);
    }
  }
  return skip;
}

export function plan(
  base: Catalog,
  { catalog, operations }: Pick<ChangeResult, 'catalog' | 'operations'>,
  dialect: CompileDialect,
): DdlPlan {
  const r = new Renderer(dialect);
  r.validate(base.objects);
  r.validate(catalog.objects);
  const existing = new Set(base.objects.filter((o) => o.kind === 'table').map((t) => t.id));
  const objects = new Map(base.objects.map((o) => [o.id, o]));
  const skip = ownedDrops(operations);
  const deferred = new Set<string>();
  const statements: string[] = [];
  const drops: { operationId: string; table: string; column?: string }[] = [];
  for (let i = 0; i < operations.length; i++) {
    const event = operations[i]!;
    const {
      before,
      op,
      target: { id },
    } = event;
    let after = event.after;
    const item = before ?? after!;
    const tableId = item.kind === 'table' ? id : item.tableId;
    // New tables are compiled from their final state. Keep existing objects in
    // operation order so name reuse and swaps through a temporary name are safe.
    if (!existing.has(tableId)) continue;
    const rename = op.endsWith('.rename');
    if (rename) {
      while (operations[i + 1]?.op === op && operations[i + 1]?.target.id === id)
        after = operations[++i]!.after;
    }
    const t = objects.get(tableId) as Table;
    if (after) objects.set(id, after);
    else objects.delete(id);
    if (skip.has(event.id) || deferred.has(id) || (rename && before!.name === after!.name))
      continue;
    const current = [...objects.values()];
    if (after) r.validate(current);
    const scope = new Scope(r, current);
    const relation = r.qualified(t);
    const alter = `alter table ${relation} `;
    const name = q(item.name);
    if (item.kind === 'table') {
      if (!after) {
        drops.push({ operationId: event.id, table: relation });
        statements.push(`drop table ${relation}`);
      } else if (rename) statements.push(`${alter}rename to ${q(after.name)}`);
      else if (after.kind === 'table' && t.comment !== after.comment)
        statements.push(...r.comments(after));
    } else if (item.kind === 'column') {
      if (!after) {
        if (r.sqlite && !current.some((o) => o.kind === 'column' && o.tableId === t.id))
          unsupported('SQLite cannot drop the last column of a table');
        drops.push({ operationId: event.id, table: relation, column: item.name });
        statements.push(`${alter}drop column ${name}`);
      } else if (rename) statements.push(`${alter}rename column ${name} to ${q(after.name)}`);
      else if (!before) {
        const d = item.definition;
        if (
          r.sqlite &&
          ((!d.nullable && d.default == null) ||
            (d.default && typeof d.default === 'object' && 'fn' in d.default))
        )
          unsupported('SQLite ADD COLUMN requires a constant default or nullable column');
        statements.push(`${alter}add column ${r.column(item)}`);
        if (d.comment !== undefined) statements.push(...r.comments(t, item));
      } else if (after.kind === 'column') statements.push(...alterColumn(r, t, item, after));
    } else if (item.kind === 'index') {
      if (rename && !r.sqlite)
        statements.push(`alter index ${r.qualified(t, item.name)} rename to ${q(after!.name)}`);
      else {
        if (before) statements.push(`drop index ${r.qualified(t, item.name)}`);
        if (after?.kind === 'index') statements.push(scope.index(t, after));
      }
    } else {
      if (r.sqlite) unsupported(`SQLite ${op} requires rebuilding ${t.name}`);
      if (rename) statements.push(`${alter}rename constraint ${name} to ${q(after!.name)}`);
      else {
        if (before) {
          if (
            current.some(
              (o) => o.kind === 'foreignKey' && !deferred.has(o.id) && o.dependencies.includes(id),
            )
          )
            unsupported(`Drop dependent foreign keys before replacing ${item.name}`);
          statements.push(`${alter}drop constraint ${name}`);
        }
        if (after?.kind === 'foreignKey') deferred.add(id);
        else if (
          after &&
          after.kind !== 'table' &&
          after.kind !== 'column' &&
          after.kind !== 'index'
        )
          statements.push(`${alter}add ${scope.constraint(after)}`);
      }
    }
  }
  const final = new Scope(r, catalog.objects);
  const foreign: string[] = [];
  for (const obj of catalog.objects) {
    if (obj.kind === 'table' && !existing.has(obj.id)) {
      const created = final.create(obj);
      statements.push(...created.statements);
      foreign.push(...created.foreign);
    } else if (obj.kind === 'foreignKey' && deferred.has(obj.id)) {
      const table = resolveTable(catalog.objects, { id: obj.tableId });
      foreign.push(`alter table ${r.qualified(table)} add ${final.constraint(obj)}`);
    }
  }
  statements.push(...foreign);
  return { dialect, statements, warnings: [...r.warnings], drops };
}
