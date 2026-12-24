import type { AtomicOperation } from '../protocol/apply.js';
import { type Catalog, children, resolveTable, type Table } from '../protocol/catalog.js';
import { requireThat } from '../protocol/input.js';
import { sqlTokens } from '../schema/checks.js';
import { rebuildColumn } from './changes.js';
import type { DdlPlan } from './plan.js';
import { Renderer, Scope, unsupported } from './render.js';
import { requireLocal } from './trusted.js';

export interface SqliteGuard {
  readonly name: string;
  readonly expected: readonly string[];
  readonly temporary: string;
}
export function rebuildTargets(
  base: Catalog,
  final: Catalog,
  operations: readonly AtomicOperation[],
) {
  const targets = new Set<string>();
  const existing = new Set(base.objects.filter((t) => t.kind === 'table').map((t) => t.id));
  const live = new Set(final.objects.map((o) => o.id));
  for (const { before, after } of operations) {
    const o = after ?? before!;
    if (
      o.kind === 'table' ||
      o.kind === 'index' ||
      !existing.has(o.tableId) ||
      !live.has(o.tableId)
    )
      continue;
    if (o.kind !== 'column') {
      targets.add(o.tableId);
      continue;
    }
    const d = o.definition;
    if (
      before?.kind === 'column' &&
      after?.kind === 'column' &&
      rebuildColumn(before.definition, after.definition)
    )
      targets.add(o.tableId);
    if (
      !before &&
      ((!d.nullable && d.default == null) ||
        (d.default && typeof d.default === 'object' && 'fn' in d.default))
    )
      targets.add(o.tableId);
  }
  // A rebuild folds column renames into the copy. Rebind incoming references as well.
  const renamed = operations
    .filter((e) => e.op === 'column.rename' && e.before?.kind === 'column')
    .map((e) => e.before!);
  let changed = true;
  while (changed) {
    changed = false;
    for (const fk of final.objects) {
      if (fk.kind !== 'foreignKey' || !existing.has(fk.tableId) || targets.has(fk.tableId))
        continue;
      if (
        renamed.some(
          (c) => c.kind === 'column' && targets.has(c.tableId) && fk.dependencies.includes(c.id),
        )
      ) {
        targets.add(fk.tableId);
        changed = true;
      }
    }
  }
  return targets;
}
export function rebuild(r: Renderer, base: Catalog, scope: Scope, t: Table) {
  const previous = resolveTable(base.objects, { id: t.id });
  const old = children(base.objects, t.id).filter((c) => c.kind === 'column');
  const columns = children(scope.objects, t.id).filter((c) => c.kind === 'column');
  const temp = `__tgm_${t.id}`;
  if ([...base.objects, ...scope.objects].some((o) => o.name.toLowerCase() === temp.toLowerCase()))
    unsupported('SQLite temporary table name collision');
  const guard: SqliteGuard = {
    name: previous.name,
    temporary: temp,
    expected: new Scope(new Renderer('sqlite'), base.objects).create(previous).statements,
  };
  const created = scope.create(t, temp).statements;
  const q = r.q;
  const to: string[] = [],
    from: string[] = [];
  for (const col of columns) {
    const src = old.find((o) => o.id === col.id);
    if (!src) {
      if (
        !col.definition.nullable &&
        col.definition.default == null &&
        !('identity' in col.definition && col.definition.identity)
      )
        unsupported(`Missing backfill for ${col.name}`);
      continue;
    }
    const a = src.definition,
      b = col.definition;
    if (
      a.type !== b.type &&
      !(
        [a.type, b.type].every((s) => s.startsWith('int')) ||
        [a.type, b.type].every((s) => s === 'string' || s === 'text')
      )
    )
      unsupported(`SQLite needs an explicit conversion for ${col.name}`);
    to.push(q(col.name));
    from.push(q(src.name));
  }
  if (
    !old.some((c) => 'identity' in c.definition && c.definition.identity) &&
    !columns.some((c) => 'identity' in c.definition && c.definition.identity)
  ) {
    const alias = ['rowid', '_rowid_', 'oid'].find(
      (n) => ![...old, ...columns].some((c) => c.name.toLowerCase() === n),
    );
    if (!alias) unsupported('Cannot preserve the hidden SQLite rowid');
    to.push(alias);
    from.push(alias);
  }
  if (!to.length) unsupported('No retained columns in SQLite rebuild');
  const sql = [
    created[0]!,
    `insert into ${q(temp)} (${to.join(', ')}) select ${from.join(', ')} from ${q(t.name)}`,
  ];
  // Deleting the largest row must not lower a surviving AUTOINCREMENT sequence.
  if (
    columns.some(
      (c) =>
        'identity' in c.definition &&
        c.definition.identity &&
        old.some((o) => o.id === c.id && 'identity' in o.definition && o.definition.identity),
    )
  ) {
    const shadow = r.string(temp),
      source = r.string(t.name);
    sql.push(
      `insert into sqlite_sequence(name,seq) select ${shadow},seq from sqlite_sequence where name=${source} and not exists(select 1 from sqlite_sequence where name=${shadow})`,
      `update sqlite_sequence set seq=max(seq,coalesce((select seq from sqlite_sequence where name=${source}),0)) where name=${shadow}`,
    );
  }
  sql.push(`drop table ${q(t.name)}`, `alter table ${q(temp)} rename to ${q(t.name)}`);
  return { guard, sql, indexes: created.slice(1) };
}

export interface SqliteConnection {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
}
function tokens(sql: string) {
  return JSON.stringify(sqlTokens(sql).map((t) => (/^[a-z_]+$/i.test(t) ? t.toLowerCase() : t)));
}
function verify(db: SqliteConnection, guard: SqliteGuard) {
  const rows = db
    .prepare(
      "select type,sql from main.sqlite_schema where (tbl_name=? and sql is not null) or type in ('view','trigger')",
    )
    .all(guard.name) as { type: string; sql: string }[];
  const expected = new Set(guard.expected.map(tokens));
  requireThat(
    rows.length === expected.size && rows.every((row) => expected.delete(tokens(row.sql))),
    'schema_drift',
    guard.name,
  );
}
/** Run a trusted SQLite plan on a dedicated synchronous connection. */
export function executeSqlitePlan(db: SqliteConnection, plan: DdlPlan) {
  requireLocal(plan);
  requireThat(
    plan.dialect === 'sqlite' && !db.inTransaction,
    'invalid_execution_context',
    'Expected an idle SQLite connection',
  );
  if (!plan.statements.length) return;
  const fk = () =>
    Number((db.prepare('pragma foreign_keys').all()[0] as { foreign_keys: number }).foreign_keys);
  const original = fk(),
    mode = plan.sqliteGuards.length ? 0 : 1;
  try {
    if (original !== mode) db.exec(`pragma foreign_keys=${mode}`);
    requireThat(fk() === mode, 'invalid_execution_context', 'Cannot set foreign_keys');
    db.exec('begin immediate');
    try {
      requireThat(
        !db.prepare('select 1 from temp.sqlite_schema limit 1').all().length,
        'schema_drift',
        'SQLite temporary objects can shadow main tables',
      );
      if (plan.sqliteGuards.length) {
        for (const flag of ['legacy_alter_table', 'ignore_check_constraints']) {
          const row = db.prepare(`pragma ${flag}`).all()[0] as Record<string, unknown>;
          requireThat(row?.[flag] === 0, 'invalid_execution_context', flag);
        }
      }
      for (const guard of plan.sqliteGuards) verify(db, guard);
      for (const sql of plan.statements) db.exec(sql);
      requireThat(
        !db.prepare('pragma foreign_key_check').all().length,
        'foreign_key_violation',
        'SQLite foreign_key_check failed',
      );
      db.exec('commit');
    } catch (error) {
      if (db.inTransaction) db.exec('rollback');
      throw error;
    }
  } finally {
    if (original !== mode) db.exec(`pragma foreign_keys=${original}`);
  }
}
