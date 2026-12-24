import type { AtomicOperation, ChangeResult } from '../protocol/apply.js';
import { type Catalog, type CatalogObject, resolveTable, type Table } from '../protocol/catalog.js';
import { addColumn, alterColumn, dropColumn, typeChanged } from './changes.js';
import { type CompileDialect, Renderer, Scope, unsupported } from './render.js';
import { analyze, type DdlRisk, owner, reviewStatus } from './risks.js';
import { rebuild, rebuildTargets, type SqliteGuard } from './sqlite.js';

export interface CompileOptions {
  /** Explicit opt-in to table copies. Run these plans with executeSqlitePlan. */
  readonly sqliteRebuild?: boolean;
}
export interface DdlStep {
  readonly id: string;
  readonly phase: 'detach' | 'alter' | 'rebuild' | 'create' | 'restore' | 'foreignKey';
  readonly operationIds: readonly string[];
  readonly dependsOn: readonly string[];
  readonly statements: readonly string[];
}
export interface DdlPlan {
  readonly dialect: CompileDialect;
  readonly statements: readonly string[];
  readonly warnings: readonly string[];
  readonly drops: readonly { operationId: string; table: string; column?: string }[];
  readonly steps: readonly DdlStep[];
  readonly transaction: 'transactional' | 'implicit_commit' | 'sqlite_guarded';
  readonly risks: readonly DdlRisk[];
  readonly status: ReturnType<typeof reviewStatus>;
  readonly sqliteGuards: readonly SqliteGuard[];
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

// Remove physical dependencies before changing a key column. Resolve them again
// against the final catalog, including inbound references from other tables.
function dependencies(r: Renderer, base: Catalog, operations: readonly AtomicOperation[]) {
  const affected = new Set<string>();
  if (r.sqlite) return affected;
  for (const e of operations) {
    const { before, after } = e;
    if (
      before?.kind === 'column' &&
      after?.kind === 'column' &&
      (typeChanged(before.definition, after.definition) ||
        (r.mssql && before.definition.nullable !== after.definition.nullable) ||
        (r.mysql && before.name !== after.name))
    )
      affected.add(before.id);
    if ((before?.kind === 'primaryKey' || before?.kind === 'unique') && e.op.endsWith('.alter'))
      affected.add(before.id);
  }
  const ids = new Set<string>();
  for (const item of base.objects) {
    if (
      item.kind === 'table' ||
      item.kind === 'column' ||
      !item.dependencies.some((id) => affected.has(id))
    )
      continue;
    if (r.mysql && item.kind !== 'foreignKey' && item.kind !== 'check') continue;
    ids.add(item.id);
  }
  return ids;
}
export function plan(
  base: Catalog,
  { catalog, operations }: Pick<ChangeResult, 'catalog' | 'operations'>,
  dialect: CompileDialect,
  options: CompileOptions = {},
): DdlPlan {
  const r = new Renderer(dialect);
  r.validate(base.objects);
  r.validate(catalog.objects);
  const existing = new Set(base.objects.filter((o) => o.kind === 'table').map((o) => o.id));
  const objects = new Map(base.objects.map((o) => [o.id, o]));
  const final = new Scope(r, catalog.objects);
  const skip = ownedDrops(operations);
  const rebuilt =
    r.sqlite && options.sqliteRebuild === true
      ? rebuildTargets(base, catalog, operations)
      : new Set<string>();
  const detached = dependencies(r, base, operations);
  const deferred = new Set<string>();
  const steps: DdlStep[] = [];
  const sqliteGuards: SqliteGuard[] = [];
  const drops: { operationId: string; table: string; column?: string }[] = [];
  function emit(phase: DdlStep['phase'], events: readonly AtomicOperation[], statements: string[]) {
    if (!statements.length) return;
    const prev = steps.at(-1);
    steps.push({
      id: `step_${steps.length + 1}`,
      phase,
      operationIds: events.map((e) => e.id),
      dependsOn: prev ? [prev.id] : [],
      statements,
    });
  }
  const forTable = (id: string) => operations.filter((e) => owner(e.after ?? e.before!) === id);
  const related = (o: CatalogObject) =>
    operations.filter((e) => e.target.id === o.id || o.dependencies.includes(e.target.id));
  for (const foreign of [true, false]) {
    for (const item of base.objects) {
      if (
        !detached.has(item.id) ||
        item.kind === 'column' ||
        item.kind === 'table' ||
        (item.kind === 'foreignKey') !== foreign
      )
        continue;
      const t = resolveTable(base.objects, { id: item.tableId });
      emit('detach', related(item), [
        item.kind === 'index' ? r.dropIndex(t, item.name) : r.dropConstraint(t, item),
      ]);
    }
  }
  for (let i = 0; i < operations.length; i++) {
    const event = operations[i]!,
      start = i;
    const {
      before,
      op,
      target: { id },
    } = event;
    let after = event.after;
    const item = before ?? after!,
      tableId = owner(item);
    if (!existing.has(tableId)) continue;
    const rename = op.endsWith('.rename');
    if (rename)
      while (operations[i + 1]?.op === op && operations[i + 1]?.target.id === id)
        after = operations[++i]!.after;
    const t = objects.get(tableId) as Table;
    if (after) objects.set(id, after);
    else objects.delete(id);
    if (
      skip.has(event.id) ||
      deferred.has(id) ||
      detached.has(id) ||
      (rename && before!.name === after!.name)
    )
      continue;
    const relation = r.qualified(t);
    if (!after && item.kind === 'column')
      drops.push({ operationId: event.id, table: relation, column: item.name });
    if (rebuilt.has(tableId) && item.kind !== 'table') continue;
    const current = [...objects.values()];
    if (after) r.validate(current);
    const scope = new Scope(r, current);
    const alter = (...sql: string[]) => emit('alter', operations.slice(start, i + 1), sql);
    if (
      rename &&
      !(r.sqlite && item.kind === 'index') &&
      !(r.mysql && (item.kind === 'foreignKey' || item.kind === 'check'))
    ) {
      if (r.sqlite && !['table', 'column'].includes(item.kind))
        unsupported(`SQLite ${op} requires a rebuild`);
      alter(...r.rename(t, item, after!.name));
    } else if (item.kind === 'table') {
      if (!after) {
        drops.push({ operationId: event.id, table: relation });
        alter(`drop table ${relation}`);
      } else if (after.kind === 'table' && t.comment !== after.comment) alter(...r.comments(after));
    } else if (item.kind === 'column') {
      if (!after) {
        if (r.sqlite && !current.some((o) => o.kind === 'column' && o.tableId === t.id))
          unsupported('SQLite cannot drop the last column');
        alter(...dropColumn(r, t, item));
      } else if (!before) alter(...addColumn(r, t, item));
      else if (after.kind === 'column') alter(...alterColumn(r, t, item, after));
    } else if (item.kind === 'index') {
      if (before) alter(r.dropIndex(t, item.name));
      if (after?.kind === 'index') alter(scope.index(t, after));
    } else {
      if (r.sqlite) unsupported(`SQLite ${op} requires rebuilding ${t.name}`);
      if (before) {
        if (
          r.mysql &&
          (item.kind === 'primaryKey' || item.kind === 'unique') &&
          current.some(
            (o) =>
              o.kind === 'column' &&
              item.dependencies.includes(o.id) &&
              'identity' in o.definition &&
              o.definition.identity,
          )
        )
          unsupported('Cannot detach an AUTO_INCREMENT key');
        alter(r.dropConstraint(t, item));
      }
      if (after?.kind === 'foreignKey') deferred.add(id);
      else if (after && after.kind !== 'table' && after.kind !== 'column' && after.kind !== 'index')
        alter(`alter table ${relation} add ${scope.constraint(after)}`);
    }
  }
  const indexes: { events: AtomicOperation[]; sql: string[] }[] = [];
  for (const id of rebuilt) {
    const table = resolveTable(catalog.objects, { id });
    const copy = rebuild(r, base, final, table);
    const events = forTable(id);
    sqliteGuards.push(copy.guard);
    emit(
      'rebuild',
      events.length ? events : operations.filter((e) => e.op === 'column.rename'),
      copy.sql,
    );
    indexes.push({
      events: events.length ? events : operations.filter((e) => e.op === 'column.rename'),
      sql: copy.indexes,
    });
  }
  for (const entry of indexes) emit('restore', entry.events, entry.sql);
  for (const obj of catalog.objects) {
    if (obj.kind === 'table' && !existing.has(obj.id))
      emit('create', forTable(obj.id), final.create(obj).statements);
  }
  for (const obj of catalog.objects) {
    if (
      !detached.has(obj.id) ||
      obj.kind === 'foreignKey' ||
      obj.kind === 'table' ||
      obj.kind === 'column'
    )
      continue;
    const t = resolveTable(catalog.objects, { id: obj.tableId });
    emit('restore', related(obj), [
      obj.kind === 'index'
        ? final.index(t, obj)
        : `alter table ${r.qualified(t)} add ${final.constraint(obj)}`,
    ]);
  }
  if (!r.sqlite)
    for (const obj of catalog.objects) {
      if (
        obj.kind !== 'foreignKey' ||
        (existing.has(obj.tableId) && !deferred.has(obj.id) && !detached.has(obj.id))
      )
        continue;
      const t = resolveTable(catalog.objects, { id: obj.tableId });
      emit('foreignKey', related(obj), [
        `alter table ${r.qualified(t)} add ${final.constraint(obj)}`,
      ]);
    }
  const transaction =
    r.mysql || r.oracle ? 'implicit_commit' : rebuilt.size ? 'sqlite_guarded' : 'transactional';
  const risks = analyze(r, base, catalog, operations, rebuilt, detached);
  const warnings = [...r.warnings];
  const first = operations[0];
  if (first) {
    const global = {
      table: '*',
      level: 'review' as const,
      operationId: first.id,
      objectId: first.target.id,
    };
    if (transaction === 'implicit_commit' && steps.length)
      risks.push({
        ...global,
        code: 'implicit_commit',
        message: 'DDL can commit independently. Prepare a recovery checkpoint before each step.',
      });
    for (const message of warnings) risks.push({ ...global, code: 'dialect_warning', message });
  }
  return {
    dialect,
    steps,
    statements: steps.flatMap((step) => step.statements),
    warnings,
    drops,
    sqliteGuards,
    transaction,
    risks,
    status: reviewStatus(risks),
  };
}
