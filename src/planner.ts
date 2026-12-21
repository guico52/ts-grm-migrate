import { quoteIdentifier } from './ddl.js';
import type { DialectName } from './dialect.js';
import type { Diff } from './diff/types.js';
import { quoteMysqlIdentifier } from './mysql/sql.js';
import { ServerSql } from './server/sql.js';
import type { SqlQueryable } from './sql.js';

export interface Risk {
  table: string;
  level: 'review' | 'unknown' | 'blocked' | 'clear';
  message: string;
  query?: string;
  count?: number;
}

// Compile read-only probes from identifiers and validated numeric bounds only.
export function planRisks(
  diff: Diff,
  dialect: DialectName,
  schema?: string,
  renames: readonly { table?: string; from: string; to: string }[] = [],
  source?: import('./schema/model.js').Schema,
): Risk[] {
  const server =
    dialect === 'mssql' || dialect === 'oracle'
      ? new ServerSql(dialect, schema ?? (dialect === 'mssql' ? 'dbo' : ''))
      : undefined;
  const q = (s: string) =>
    server
      ? server.identifier(s)
      : dialect === 'mysql'
        ? quoteMysqlIdentifier(s)
        : quoteIdentifier(s);
  // Inspection runs before the rename SQL, against existing physical names.
  const original = (name: string, table?: string) =>
    renames.find((r) => r.table === table && r.to === name)?.from ?? name;
  const table = (name: string) =>
    server?.schema ? server.table(original(name)) : q(original(name));
  const risks: Risk[] = diff.destructive.map((d) => ({
    table: d.table,
    level: 'review',
    message: `${d.kind}: review data loss before execution`,
  }));
  const count = dialect === 'mssql' ? 'count_big(*)' : 'count(*)';
  for (const change of diff.changes) {
    if (change.kind !== 'ALTER_TABLE') continue;
    const name = change.table;
    const t = table(name);
    const column = (col: string) => q(original(col, name));
    const check = (message: string, from: string) =>
      risks.push({
        table: name,
        level: 'unknown',
        message,
        query: `select ${count} as violations from ${from}`,
      });
    const unique = (columns: readonly string[]) => {
      const cols = columns.map(column);
      const where =
        dialect === 'mssql' ? '' : `where ${cols.map((c) => `${c} is not null`).join(' and ')}`;
      check(
        `duplicate groups: ${columns.join(', ')}`,
        `(select ${cols.join(',')} from ${t} ${where} group by ${cols.join(',')} having ${count}>1) duplicates`,
      );
    };
    for (const c of change.columns) {
      if (
        c.kind === 'ADD_COLUMN' &&
        !c.column.nullable &&
        !c.column.default &&
        !c.column.autoIncrement
      )
        check(`${c.column.name}: add nullable, backfill in batches, then enforce NOT NULL`, t);
      if (c.kind !== 'ALTER_COLUMN') continue;
      if (c.nullable === false)
        check(
          `${c.column}: backfill NULLs before NOT NULL`,
          `${t} where ${column(c.column)} is null`,
        );
      const limit = c.type?.match(/^(?:n?varchar2?|character varying|char)\s*\((\d+)\)$/i)?.[1];
      if (source && c.type && !limit) {
        const col = column(c.column);
        const old =
          source.tables.find((t) => t.name === name)?.columns.find((x) => x.name === c.column)
            ?.type ?? '';
        const numeric =
          /^(?:smallint|integer|int|bigint|numeric|decimal|number|real|double|float)/i.test(old);
        const decimal = /^(?:numeric|decimal|number)\((\d{1,3})(?:,\s*(\d{1,3}))?\)$/i.exec(c.type);
        const width = /^(smallint|integer|int|bigint)$/i.exec(c.type);
        const scale = Number(decimal?.[2] ?? 0);
        const precision = Number(decimal?.[1] ?? 0);
        const message = `${c.column}: verify conversion and precision`;
        const unknown = () => risks.push({ table: name, level: 'unknown', message });
        if (
          (width || decimal) &&
          (numeric || dialect === 'sqlite') &&
          (!decimal || (precision > 0 && precision <= 38 && scale <= precision))
        ) {
          const bits = width
            ? ({ smallint: 16, int: 32, integer: 32, bigint: 64 } as Record<string, number>)[
                width[1]!.toLowerCase()
              ]!
            : 0;
          const bound = width
            ? String(2n ** BigInt(bits - 1))
            : `1${'0'.repeat(precision - scale)}`;
          const extra = dialect === 'sqlite' ? `typeof(${col}) not in ('integer','real') or ` : '';
          check(
            message,
            `${t} where ${col} is not null and (${extra}${col} ${width ? '<' : '<='} -${bound} or ${col} >= ${bound} or ${col} <> round(${col},${scale}))`,
          );
        } else if (width && dialect === 'mssql') {
          check(
            message,
            `${t} where ${col} is not null and try_convert(${width[1]},${col}) is null`,
          );
        } else unknown();
      }
      if (limit) {
        const col = column(c.column);
        const len =
          dialect === 'mssql'
            ? `datalength(${col})`
            : dialect === 'mysql'
              ? `char_length(${col})`
              : `length(${col})`;
        const bound = Number(limit) * (dialect === 'mssql' && /^n/i.test(c.type!) ? 2 : 1);
        check(
          `${c.column}: migrate oversized values before narrowing`,
          `${t} where ${len} > ${bound}`,
        );
      }
    }
    for (const item of change.constraints) {
      if (item.kind !== 'ADD_CONSTRAINT') continue;
      const c = item.constraint;
      if (c.kind === 'UNIQUE' || c.kind === 'PRIMARY_KEY') unique(c.columns);
      if (c.kind === 'PRIMARY_KEY')
        check(
          'backfill NULL primary key values before adding the key',
          `${t} where ${c.columns.map((n) => `${column(n)} is null`).join(' or ')}`,
        );
      if (c.kind === 'FOREIGN_KEY') {
        const populated = c.columns.map((n) => `src.${column(n)} is not null`).join(' and ');
        const match = c.columns
          .map(
            (n, i) =>
              `src.${column(n)}=ref.${q(original(c.referencedColumns[i]!, c.referencedTable))}`,
          )
          .join(' and ');
        check(
          `orphan keys to ${c.referencedTable}`,
          `${t} src where ${populated} and not exists (select 1 from ${table(c.referencedTable)} ref where ${match})`,
        );
      }
    }
    for (const i of change.indexes)
      if (i.kind === 'ADD_INDEX') {
        risks.push({
          table: name,
          level: 'review',
          message: `${i.index.name}: estimate table size and use online index creation or a maintenance window`,
        });
        if (i.index.unique && !i.index.predicate) unique(i.index.columns);
        if (i.index.unique && i.index.predicate)
          risks.push({
            table: name,
            level: 'unknown',
            message: `${i.index.name}: check duplicate keys matching the index predicate manually`,
          });
      }
  }
  return risks;
}

export async function inspectRisks(risks: Risk[], db: SqlQueryable) {
  for (const risk of risks) {
    if (!risk.query) continue;
    delete risk.count;
    risk.level = 'unknown';
    try {
      const { rows } = await db.query(risk.query);
      const value = rows[0]?.violations ?? rows[0]?.VIOLATIONS;
      if (
        rows.length !== 1 ||
        !['number', 'bigint', 'string'].includes(typeof value) ||
        !/^\d+$/.test(String(value))
      )
        continue;
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 0) continue;
      risk.count = count;
      risk.level = count ? 'blocked' : 'clear';
    } catch {
      risk.level = 'unknown';
    }
  }
}

export async function estimateRows(
  dialect: DialectName,
  db: SqlQueryable | undefined,
  schema = 'public',
  original: string,
) {
  let estimatedRows: number | null = null;
  if (db && (dialect === 'postgres' || dialect === 'mysql')) {
    try {
      const { rows } =
        dialect === 'postgres'
          ? await db.query(
              'select c.reltuples as estimate from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and c.relname=$2',
              [schema, original],
            )
          : await db.query(
              'select TABLE_ROWS as estimate from information_schema.tables where table_schema=database() and table_name=?',
              [original],
            );
      const raw = rows[0]?.estimate;
      if (raw != null && Number.isFinite(Number(raw)) && Number(raw) >= 0)
        estimatedRows = Math.round(Number(raw));
    } catch {
      /* Restricted catalogs leave the estimate unknown. */
    }
  }
  return estimatedRows;
}
/** Catalog estimates only. A server may choose a stricter lock or a table copy. */
export async function assessImpact(
  diff: Diff,
  dialect: DialectName,
  db?: SqlQueryable,
  schema = 'public',
  renames: readonly { table?: string; from: string; to: string }[] = [],
) {
  const impacts = [];
  for (const change of diff.changes) {
    if (change.kind === 'CREATE_TABLE') continue;
    const table = change.table;
    const original = renames.find((r) => !r.table && r.to === table)?.from ?? table;
    const estimatedRows = await estimateRows(dialect, db, schema, original);
    const indexOnly =
      change.kind === 'ALTER_TABLE' &&
      !change.columns.length &&
      !change.constraints.length &&
      change.indexes.length > 0;
    const supported = dialect === 'postgres' || dialect === 'mysql';
    const advice =
      indexOnly && dialect === 'postgres'
        ? 'Review CREATE/DROP INDEX CONCURRENTLY outside a transaction'
        : indexOnly && dialect === 'mysql'
          ? 'Test ALGORITHM=INPLACE, LOCK=NONE on a replica'
          : change.kind === 'DROP_TABLE'
            ? 'Stop writes and retain a backup before removal'
            : 'Expand, backfill in batches, validate, then contract';
    impacts.push({
      table,
      estimatedRows,
      lock: !supported
        ? 'unknown'
        : dialect === 'mysql'
          ? 'metadata-lock'
          : indexOnly
            ? 'writes-may-block'
            : 'exclusive-possible',
      rewrite: !supported
        ? 'unknown'
        : indexOnly
          ? 'index-build'
          : change.kind === 'DROP_TABLE'
            ? 'drop'
            : 'possible',
      advice,
    });
  }
  return impacts;
}
