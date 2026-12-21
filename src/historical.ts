import { quoteIdentifier } from './ddl.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { quoteMysqlIdentifier } from './mysql/sql.js';
import { ServerSql } from './server/sql.js';
import type { SqlQueryable } from './sql.js';
import { FileMigrationStore } from './store.js';

/** Resolve and pin a past revision without evaluating current models. */
export async function historicalSchema(dir: string, dialect: DialectName, id: string) {
  const { points } = await new FileMigrationStore(dir, dialect).loadHistory();
  const schema = points.get(id);
  if (!schema) throw diagnostic('flow_workflow_13', id);
  const server = new ServerSql('mssql', '');
  const quote =
    dialect === 'mysql'
      ? quoteMysqlIdentifier
      : dialect === 'mssql'
        ? server.identifier.bind(server)
        : quoteIdentifier;
  const types = schema.tables
    .map(
      (t) =>
        `${JSON.stringify(t.name)}:{${t.columns
          .map((c) => {
            const type = /^(smallint|integer|int|real|float|double)\b/i.test(c.type)
              ? 'number'
              : /^(varchar|nvarchar|varchar2|char|text)\b/i.test(c.type)
                ? 'string'
                : /^(bigint|numeric|decimal|number)\b/i.test(c.type)
                  ? 'string | number | bigint'
                  : 'unknown';
            return `${JSON.stringify(c.name)}:${type}${c.nullable ? ' | null' : ''}`;
          })
          .join(';')}}`,
    )
    .join(';\n');
  return {
    declaration: `export interface HistoricalRows {\n${types}\n}\n`,
    connect(db: SqlQueryable) {
      return {
        async select(
          table: string,
          columns: readonly string[],
          where: Readonly<Record<string, unknown>>,
        ) {
          const target = schema.tables.find((t) => t.name === table);
          const keys = Object.keys(where);
          if (
            !target ||
            !columns.length ||
            !keys.length ||
            [...columns, ...keys].some((n) => !target.columns.some((c) => c.name === n))
          )
            throw diagnostic('data_invalid');
          const params: unknown[] = [];
          const filter = keys.map((k) => {
            if (where[k] === null) return `${quote(k)} is null`;
            const i = params.push(where[k]);
            return `${quote(k)} = ${dialect === 'postgres' ? `$${i}` : dialect === 'oracle' ? `:${i}` : dialect === 'mssql' ? `@p${i}` : '?'}`;
          });
          return (
            await db.query(
              `select ${columns.map(quote).join(',')} from ${quote(table)} where ${filter.join(' and ')}`,
              params,
            )
          ).rows;
        },
      };
    },
  };
}
