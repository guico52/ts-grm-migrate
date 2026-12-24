import { inspectRisks, type Risk } from '../planner.js';
import type { AtomicOperation } from '../protocol/apply.js';
import type { Catalog, CatalogObject } from '../protocol/catalog.js';
import type { Reference } from '../protocol/language.js';
import type { SqlQueryable } from '../sql.js';
import { typeChanged } from './changes.js';
import type { DdlPlan } from './plan.js';
import { type Renderer, Scope } from './render.js';
import { requireLocal } from './trusted.js';

export type RiskCode =
  | 'drop_table'
  | 'drop_column'
  | 'drop_constraint'
  | 'drop_index'
  | 'replace_dependency'
  | 'rebuild_table'
  | 'add_required'
  | 'not_null'
  | 'type_change'
  | 'narrowing'
  | 'duplicate_key'
  | 'orphan_key'
  | 'check_violation'
  | 'build_index'
  | 'implicit_commit'
  | 'dialect_warning';
export interface DdlRisk extends Risk {
  code: RiskCode;
  operationId: string;
  objectId: string;
}
export function reviewStatus(risks: readonly DdlRisk[]) {
  if (risks.some((x) => x.level === 'blocked')) return 'blocked' as const;
  if (risks.some((x) => x.level === 'unknown')) return 'unknown' as const;
  if (risks.some((x) => x.level === 'review')) return 'review' as const;
  return 'clear' as const;
}
/** Run only the preflight SELECTs on a trusted, locally compiled plan. */
export async function inspectDdlPlan(plan: DdlPlan, db: SqlQueryable) {
  requireLocal(plan);
  const risks = plan.risks.map((x) => ({ ...x }));
  await inspectRisks(risks, db);
  return { risks, status: reviewStatus(risks) };
}
export function owner(o: CatalogObject) {
  return o.kind === 'table' ? o.id : o.tableId;
}
export function analyze(
  r: Renderer,
  base: Catalog,
  final: Catalog,
  operations: readonly AtomicOperation[],
  rebuilt: Set<string>,
  detached: Set<string>,
) {
  const risks: DdlRisk[] = [];
  const old = new Map(base.objects.map((o) => [o.id, o]));
  const next = new Map(final.objects.map((o) => [o.id, o]));
  const source = new Scope(r, base.objects);
  const count = r.mssql ? 'count_big(*)' : 'count(*)';
  const q = r.q;
  const column = (ref: Reference) => {
    const c = typeof ref === 'string' ? undefined : old.get(ref.id);
    return c?.kind === 'column' ? q(c.name) : undefined;
  };
  const marked = new Set<string>();
  for (const e of operations) {
    const item = e.after ?? e.before!;
    const t = old.get(owner(item));
    if (t?.kind !== 'table') continue;
    const table = r.qualified(t);
    const risk = (code: RiskCode, message: string, from?: string, review = false) => {
      risks.push({
        code,
        operationId: e.id,
        objectId: item.id,
        table,
        message,
        level: review ? 'review' : 'unknown',
        ...(from ? { query: `select ${count} as violations from ${from}` } : {}),
      });
    };
    if (rebuilt.has(t.id) && !marked.has(t.id)) {
      marked.add(t.id);
      risk(
        'rebuild_table',
        'Copy rows and replace the table under an exclusive writer lock',
        undefined,
        true,
      );
    }
    if (!next.has(t.id) && item.kind !== 'table') continue;
    if (
      detached.size &&
      e.op === 'column.alter' &&
      base.objects.some((o) => detached.has(o.id) && o.dependencies.includes(item.id))
    )
      risk(
        'replace_dependency',
        'Dependent keys, checks or indexes must be rebuilt',
        undefined,
        true,
      );
    if (!e.after) {
      if (!old.has(item.id)) continue;
      const code =
        item.kind === 'table'
          ? 'drop_table'
          : item.kind === 'column'
            ? 'drop_column'
            : item.kind === 'index'
              ? 'drop_index'
              : 'drop_constraint';
      risk(code, `Review removal of ${item.kind} ${item.name}`, undefined, true);
      continue;
    }
    if (e.op.endsWith('.rename') || item.kind === 'table') continue;
    if (item.kind === 'column') {
      const a = e.before?.kind === 'column' ? e.before.definition : undefined;
      const b = item.definition;
      const col = column({ id: item.id });
      if (!a) {
        if (!b.nullable && b.default == null && !('identity' in b && b.identity))
          risk('add_required', `${item.name} needs a backfill on a populated table`, table);
        continue;
      }
      if (!b.nullable && a.nullable)
        risk(
          'not_null',
          `NULL values in ${item.name}`,
          col ? `${table} where ${col} is null` : undefined,
        );
      if (typeChanged(a, b)) {
        const label = `Check conversion of ${item.name} from ${a.type} to ${b.type}`;
        risk('type_change', label, undefined, true);
        if ('length' in b && (!('length' in a) || b.length < a.length)) {
          const len = r.mssql ? 'datalength' : r.mysql ? 'char_length' : 'length';
          risk(
            'narrowing',
            `Values longer than ${b.length} in ${item.name}`,
            col ? `${table} where ${len}(${col}) > ${b.length * (r.mssql ? 2 : 1)}` : undefined,
          );
        } else if (
          (b.type === 'decimal' || b.type.startsWith('int')) &&
          /^(int|float|decimal)/.test(a.type)
        ) {
          if (b.type === 'decimal' && b.precision > 1000) {
            risk('narrowing', 'Verify high precision numeric values manually');
            continue;
          }
          const integer = b.type !== 'decimal';
          const scale = integer ? 0 : b.scale;
          const bound = integer
            ? String(2n ** (BigInt(b.type.slice(3)) - 1n))
            : `1${'0'.repeat(b.precision - scale)}`;
          const value =
            r.dialect === 'postgres' && a.type.startsWith('float')
              ? `cast(${col} as numeric)`
              : col;
          const storage = r.sqlite ? `typeof(${col}) not in ('integer','real') or ` : '';
          risk(
            'narrowing',
            'Check range and rounding',
            col
              ? `${table} where ${col} is not null and (${storage}${col} ${integer ? '<' : '<='} -${bound} or ${col} >= ${bound} or ${col} <> round(${value}, ${scale}))`
              : undefined,
          );
        } else if (a.type !== b.type) risk('narrowing', 'Verify conversion manually');
      }
      continue;
    }
    if (item.kind === 'index')
      risk('build_index', 'Index creation can block concurrent writes', undefined, true);
    if (item.kind === 'check') {
      const known = item.dependencies.every((id) => old.has(id));
      risk(
        'check_violation',
        `Check ${item.name}`,
        known ? `${table} where not (${source.expr(item.definition.expression)})` : undefined,
      );
    } else if (item.kind === 'foreignKey') {
      const refs = item.definition.references;
      const parent =
        typeof refs.table === 'object' && 'id' in refs.table ? old.get(refs.table.id) : undefined;
      const local = item.definition.columns.map(column),
        remote = refs.columns.map(column);
      const populated = local.map((c) => `src.${c} is not null`).join(' and ');
      const join = local.map((c, i) => `src.${c} = dst.${remote[i]}`).join(' and ');
      risk(
        'orphan_key',
        `Orphan rows for ${item.name}`,
        parent?.kind === 'table' && local.every(Boolean) && remote.every(Boolean)
          ? `${table} src where ${populated} and not exists (select 1 from ${r.qualified(parent)} dst where ${join})`
          : undefined,
      );
    } else if (item.kind !== 'index' || item.definition.unique) {
      const cols = item.definition.columns.map((c) =>
        column(typeof c === 'object' && 'column' in c ? c.column : c),
      );
      const keys = cols.join(', ');
      const filter = r.mssql
        ? ''
        : ` where ${cols.map((c) => `${c} is not null`).join(r.oracle ? ' or ' : ' and ')}`;
      risk(
        'duplicate_key',
        `Duplicate groups for ${item.name}`,
        cols.every(Boolean)
          ? `(select ${keys} from ${table}${filter} group by ${keys} having ${count} > 1) duplicates`
          : undefined,
      );
      if (item.kind === 'primaryKey')
        risk(
          'not_null',
          'NULL primary key values',
          cols.every(Boolean)
            ? `${table} where ${cols.map((c) => `${c} is null`).join(' or ')}`
            : undefined,
        );
    }
  }
  for (const tableId of rebuilt) {
    if (marked.has(tableId)) continue;
    const table = old.get(tableId);
    const origin = operations.find(
      (e) =>
        e.op === 'column.rename' &&
        final.objects.some(
          (o) =>
            o.kind === 'foreignKey' &&
            o.tableId === tableId &&
            o.dependencies.includes(e.target.id),
        ),
    );
    if (origin && table?.kind === 'table')
      risks.push({
        code: 'rebuild_table',
        table: r.qualified(table),
        level: 'review',
        objectId: tableId,
        operationId: origin.id,
        message: 'Rebuild the referencing table to retain the foreign key after a column rename',
      });
  }
  return risks;
}
