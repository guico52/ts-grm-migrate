import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { ServerSql } from './server/sql.js';
import type { SqlQueryable } from './sql.js';

const ident = (s: string) => {
  if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(s)) throw diagnostic('native_unsupported', s);
  return s;
};
function literal(value: string) {
  if (!value || /[\\\0]/.test(value)) throw diagnostic('native_unsupported', 'label');
  return `'${value.replaceAll("'", "''")}'`;
}
// @see https://www.postgresql.org/docs/current/sql-altertype.html
export function enumChanges(name: string, before: readonly string[], after: readonly string[]) {
  const type = `"${ident(name)}"`;
  if (
    !after.length ||
    new Set(after).size !== after.length ||
    before.some((v, i) => v !== after[i])
  )
    throw diagnostic('native_unsupported', name);
  const labels = after.map(literal);
  return before.length
    ? labels.slice(before.length).map((v) => `alter type ${type} add value ${v}`)
    : [`create type ${type} as enum (${labels.join(', ')})`];
}
export type NativeObject =
  | { kind: 'domain'; name: string; base: 'integer' | 'bigint' | 'text'; check?: string }
  | { kind: 'sequence'; schema: string; name: string; start: number; increment: number }
  | {
      kind: 'computed';
      schema: string;
      table: string;
      name: string;
      expression: string;
      persisted: boolean;
    }
  | { kind: 'function-index'; schema: string; table: string; name: string; expression: string };

// Expressions are trusted migration input, never generated from application data.
export function nativeStatement(o: NativeObject) {
  const name = ident(o.name);
  const expr = (s: string) => {
    if (!s.trim() || /;|--|\/\*/.test(s)) throw diagnostic('native_unsupported', name);
    return s;
  };
  if (o.kind === 'domain') {
    if (!['integer', 'bigint', 'text'].includes(o.base))
      throw diagnostic('native_unsupported', name);
    return `create domain "${name}" as ${o.base}${o.check ? ` check (${expr(o.check)})` : ''}`;
  }
  const db = new ServerSql(o.kind === 'computed' ? 'mssql' : 'oracle', ident(o.schema));
  if (o.kind === 'sequence') {
    if (!Number.isSafeInteger(o.start) || !Number.isSafeInteger(o.increment) || !o.increment)
      throw diagnostic('native_unsupported', name);
    return `create sequence ${db.table(name)} start with ${o.start} increment by ${o.increment}`;
  }
  const table = db.table(ident(o.table));
  return o.kind === 'computed'
    ? `alter table ${table} add ${db.identifier(name)} as (${expr(o.expression)})${o.persisted ? ' persisted' : ''}`
    : `create index ${db.table(name)} on ${table} (${expr(o.expression)})`;
}

// @see https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/ALL_IND_EXPRESSIONS.html
// @see https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-computed-columns-transact-sql
const queries = {
  postgres: [
    'select t.typname as name,e.enumlabel as label from pg_type t join pg_namespace n on n.oid=t.typnamespace join pg_enum e on e.enumtypid=t.oid where n.nspname=$1 order by t.typname,e.enumsortorder',
    'select domain_name as name,data_type as base from information_schema.domains where domain_schema=$1 order by domain_name',
  ],
  mysql: [
    "select table_name,column_name,column_type,generation_expression from information_schema.columns where table_schema=? and (data_type='enum' or generation_expression<>'') order by table_name,ordinal_position",
  ],
  mssql: [
    'select t.name as table_name,c.name,c.definition,c.is_persisted from sys.computed_columns c join sys.tables t on t.object_id=c.object_id where schema_name(t.schema_id)=@p1 order by t.name,c.name',
    'select name,start_value,increment from sys.sequences where schema_name(schema_id)=@p1 order by name',
  ],
  oracle: [
    'select sequence_name,increment_by,min_value,max_value from all_sequences where sequence_owner=:1 order by sequence_name',
    'select table_name,index_name,column_position,column_expression from all_ind_expressions where index_owner=:1 order by index_name,column_position',
  ],
};
export const nativeCapabilities = {
  postgres: ['enum', 'domain'],
  mysql: ['native-column'],
  mssql: ['computed', 'sequence'],
  oracle: ['sequence', 'function-index'],
  sqlite: [],
};
export async function nativeCatalog(
  db: SqlQueryable,
  dialect: DialectName,
  schemas: readonly string[],
) {
  if (dialect === 'sqlite' || !schemas.length || new Set(schemas).size !== schemas.length)
    throw diagnostic('native_unsupported', dialect);
  const objects = [];
  for (const schema of schemas) {
    ident(schema);
    for (const [i, sql] of queries[dialect].entries()) {
      const { rows } = await db.query(sql, [schema]);
      objects.push({
        schema,
        kind: nativeCapabilities[dialect][i],
        rows: rows.map((r) =>
          Object.fromEntries(
            Object.entries(r).map(([k, v]) => [
              k.toLowerCase(),
              typeof v === 'bigint' ? String(v) : v,
            ]),
          ),
        ),
      });
    }
  }
  return objects;
}
