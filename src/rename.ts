import { createInterface } from 'node:readline/promises';
import { quoteIdentifier } from './ddl.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { quoteMysqlIdentifier } from './mysql/sql.js';
import type { Schema } from './schema/model.js';
import { ServerSql } from './server/sql.js';

export interface Rename {
  table?: string;
  from: string;
  to: string;
}
export async function renameSchema(
  source: Schema,
  target: Schema,
  dialect: DialectName,
  mappings: readonly Rename[],
  interactive = false,
  schema?: string,
) {
  const q = dialect === 'mysql' ? quoteMysqlIdentifier : quoteIdentifier;
  const sql: string[] = [];
  const applied: Rename[] = [];
  const renamedTables = new Set<string>();
  let tables = source.tables;
  const literal = (s: string) => `N'${s.replaceAll("'", "''")}'`;
  const checked = (s: string) => {
    if (!s || s.includes('\0')) throw diagnostic('flow_rename_1');
  };
  function apply({ table, from, to }: Rename) {
    checked(from);
    checked(to);
    const before = table === undefined ? tables : tables.find((t) => t.name === table)?.columns;
    const after =
      table === undefined ? target.tables : target.tables.find((t) => t.name === table)?.columns;
    // A later generation may start from the already-renamed checkpoint.
    if (
      before?.some((c) => c.name === to) &&
      !before.some((c) => c.name === from) &&
      after?.some((c) => c.name === to) &&
      !after.some((c) => c.name === from)
    )
      return;
    if (
      !before?.some((c) => c.name === from) ||
      before.some((c) => c.name === to) ||
      !after?.some((c) => c.name === to) ||
      after.some((c) => c.name === from)
    )
      throw diagnostic('flow_rename_2', from, to);
    applied.push({ table, from, to });
    renamedTables.add(table ?? from);
    if (dialect === 'mssql') {
      const names = new ServerSql('mssql', schema ?? 'dbo');
      const old =
        table === undefined ? names.table(from) : `${names.table(table)}.${names.identifier(from)}`;
      sql.push(
        `exec sp_rename ${literal(old)}, ${literal(to)}, '${table === undefined ? 'OBJECT' : 'COLUMN'}'`,
      );
    } else {
      const name = table ?? from;
      const full = dialect === 'oracle' && schema ? `${q(schema)}.${q(name)}` : q(name);
      sql.push(
        `alter table ${full} rename ${table === undefined ? '' : `column ${q(from)} `}to ${q(to)}`,
      );
    }
    const replace = (s: string) => (s === from ? to : s);
    tables = tables.map((t) => {
      const local = table === t.name;
      if (
        local &&
        (t.constraints.some((c) => c.kind === 'CHECK') ||
          t.indexes.some((i) => i.predicate || i.expression || i.unsupported) ||
          t.columns.some((c) => c.generated))
      )
        throw diagnostic('flow_rename_3');
      return {
        ...t,
        name: table === undefined ? replace(t.name) : t.name,
        columns: local ? t.columns.map((c) => ({ ...c, name: replace(c.name) })) : t.columns,
        indexes: local
          ? t.indexes.map((i) => ({ ...i, columns: i.columns.map(replace) }))
          : t.indexes,
        constraints: t.constraints.map((c) => {
          if (c.kind === 'CHECK') return c;
          const columns = local ? c.columns.map(replace) : c.columns;
          if (c.kind !== 'FOREIGN_KEY') return { ...c, columns };
          return {
            ...c,
            columns,
            referencedTable: table === undefined ? replace(c.referencedTable) : c.referencedTable,
            referencedColumns:
              table === c.referencedTable ? c.referencedColumns.map(replace) : c.referencedColumns,
          };
        }),
      };
    });
  }
  for (const mapping of mappings) apply(mapping);
  if (interactive) {
    if (!process.stdin.isTTY) throw diagnostic('flow_rename_4');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const ask = async (
        before: readonly { name: string }[],
        after: readonly { name: string }[],
        table?: string,
      ) => {
        const added = after
          .filter((c) => !before.some((b) => b.name === c.name))
          .map((c) => c.name);
        for (const old of before.filter((c) => !after.some((a) => a.name === c.name))) {
          if (!added.length) break;
          const name = await rl.question(
            `Rename ${table ? `${table}.` : ''}${old.name} to [${added.join(', ')}] (blank skips): `,
          );
          if (!name) continue;
          if (!added.includes(name)) throw diagnostic('flow_rename_5');
          apply({ table, from: old.name, to: name });
          added.splice(added.indexOf(name), 1);
        }
      };
      await ask(tables, target.tables);
      for (const t of tables) {
        const next = target.tables.find((x) => x.name === t.name);
        if (next) await ask(t.columns, next.columns, t.name);
      }
    } finally {
      rl.close();
    }
  }
  return { from: { tables }, sql, renamedTables, applied };
}

export function relationRenames(
  tables: Record<string, { from?: string; columns?: Record<string, string> }>,
): Rename[] {
  return [
    ...Object.entries(tables).flatMap(([to, t]) =>
      t.from === undefined ? [] : [{ from: t.from, to }],
    ),
    ...Object.entries(tables).flatMap(([table, t]) =>
      Object.entries(t.columns ?? {}).map(([to, from]) => ({ table, from, to })),
    ),
  ];
}
