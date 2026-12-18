import type { DdlContext, DdlGenerator, DdlGeneratorOptions } from '../ddl.js';
import { columnSql, createTableSql, indexSql, quoteIdentifier } from '../ddl.js';
import { diagnostic } from '../diagnostics/error.js';
/** SQLite 支持普通的 CREATE TABLE、ADD COLUMN 和独立索引。
 * 重建表必须由执行器检查实时对象、恢复索引并核验外键。
 */
import type { AlterTable, ColumnChange, Diff, IndexChange } from '../diff/types.js';
import type { Dialect } from '../introspector.js';
import type { Schema, Table as SchemaTable } from '../schema/model.js';

const q = quoteIdentifier;

export class SqliteDdlGenerator implements DdlGenerator {
  readonly dialect: Dialect = 'sqlite';

  constructor(private readonly _options: DdlGeneratorOptions = {}) {}

  statements(diff: Diff, context?: DdlContext): ReadonlyArray<string> {
    const sql: Array<string> = [];
    const drops = diff.changes.filter((c) => c.kind === 'DROP_TABLE');
    const ordered = new Set<string>();
    const visiting = new Set<string>();
    const visit = (name: string): void => {
      if (ordered.has(name)) return;
      if (visiting.has(name)) throw diagnostic('sqlite_cycle', name);
      visiting.add(name);
      for (const table of context?.from.tables ?? []) {
        if (
          drops.some((d) => d.table === table.name) &&
          table.constraints.some((c) => c.kind === 'FOREIGN_KEY' && c.referencedTable === name)
        )
          visit(table.name);
      }
      visiting.delete(name);
      ordered.add(name);
    };
    for (const drop of drops) visit(drop.table);
    for (const change of diff.changes) {
      switch (change.kind) {
        case 'CREATE_TABLE':
          sql.push(...this._createTable(change.table));
          break;
        case 'DROP_TABLE':
          // DROP TABLE 推迟到引用它的表都删除之后。
          // @see https://www.sqlite.org/lang_droptable.html
          break;
        case 'ALTER_TABLE':
          sql.push(...this._alterTable(change, context));
          break;
      }
    }
    sql.push(...[...ordered].map((name) => `drop table ${q(name)}`));
    return sql;
  }

  createStatements(schema: Schema): ReadonlyArray<string> {
    const sql: Array<string> = [];
    for (const table of schema.tables) {
      sql.push(...this._createTable(table));
    }
    return sql;
  }

  private _createTable(table: SchemaTable): ReadonlyArray<string> {
    if (table.constraints.some((c) => c.kind === 'FOREIGN_KEY' && c.deferrable)) {
      throw diagnostic('unsupported_structure', table.name, diagnostic('structure_deferred_fk'));
    }
    // 模型侧声明了 default / autoIncrement（`ts-grm-patches`，见 src/schema/patches.ts）时
    // 不能复用 ts-grm 原生建表：原生 toCreationStatements 不表达这两个能力，会静默丢掉它们。
    // 自建路径的 SQLite 细节（AUTOINCREMENT 必须内联在主键上）见 src/ddl.ts。
    if (this._requiresSelfBuiltTable(table)) {
      return [
        createTableSql(table, 'sqlite'),
        ...table.indexes.map((index) => indexSql(table.name, index)),
      ];
    }
    const tableDef = this._options.tableDefs?.get(table.name);
    if (tableDef != null) {
      if (this._options.driver == null) {
        throw diagnostic('ddl_sqlite_1', table.name);
      }
      return [
        ...tableDef.toCreationStatements(this._options.driver),
        ...table.indexes.map((index) => indexSql(table.name, index)),
      ];
    }
    return [
      createTableSql(table, 'sqlite'),
      ...table.indexes.map((index) => indexSql(table.name, index)),
    ];
  }

  /** 表里是否有模型侧声明、而原生建表表达不了的列属性 */
  private _requiresSelfBuiltTable(table: SchemaTable): boolean {
    return table.columns.some(
      (c) => c.autoIncrement || (c.default !== undefined && c.default !== ''),
    );
  }

  private _alterTable(change: AlterTable, context?: DdlContext): ReadonlyArray<string> {
    const sql: Array<string> = [];

    const needRebuild =
      change.columns.some((c) => c.kind !== 'ADD_COLUMN') || change.constraints.length > 0;
    if (needRebuild) {
      return this._rebuildTable(change, context);
    } else {
      for (const col of change.columns) {
        if (col.kind === 'ADD_COLUMN') {
          sql.push(...this._addColumn(q(change.table), col));
        }
      }
    }
    // New index keys may refer to columns added by this migration.
    return [...sql, ...this._indexChanges(q(change.table), change.indexes)];
  }

  /** 纯 ADD_COLUMN 原地执行（SQLite 对 not null / unique 有额外限制，注释提示） */
  private _addColumn(
    table: string,
    col: Extract<ColumnChange, { readonly kind: 'ADD_COLUMN' }>,
  ): ReadonlyArray<string> {
    const column = col.column;
    if (column.autoIncrement) {
      throw diagnostic('ddl_sqlite_2', table, column.name);
    }
    const sql = `alter table ${table} add column ${columnSql(column, 'sqlite')}`;
    return column.nullable
      ? [sql]
      : [
          sql,
          '-- Note: SQLite cannot add a NOT NULL column without a default; rebuild the table if this fails',
        ];
  }

  // @see https://www.sqlite.org/lang_altertable.html#making_other_kinds_of_table_schema_changes
  private _rebuildTable(change: AlterTable, context?: DdlContext): readonly string[] {
    const name = change.table;
    const from = context?.from.tables.find((t) => t.name === name);
    const to = context?.to.tables.find((t) => t.name === name);
    if (!from || !to) throw diagnostic('ddl_sqlite_3', name);
    const common = to.columns.filter((c) => from.columns.some((x) => x.name === c.name));
    if (
      !common.length ||
      from.columns.some((c) => c.autoIncrement) ||
      to.columns.some((c) => c.autoIncrement) ||
      from.indexes.some((i) => i.unsupported)
    )
      throw diagnostic('flow_ddl_sqlite_1', name);
    const temp = `__tgm_rebuild_${name}`;
    const cols = common.map((c) => q(c.name)).join(', ');
    const columns = to.columns.map((c) => {
      const old = from.columns.find((x) => x.name === c.name);
      return { ...c, default: c.default ?? old?.default };
    });
    const marker = JSON.stringify({
      name,
      source: from,
      retained: common.map((c) => c.name),
      managed: [
        ...to.indexes.map((i) => i.name),
        ...change.indexes.filter((i) => i.kind === 'DROP_INDEX').map((i) => i.index.name),
      ],
    });
    return [
      `-- tgm:sqlite-rebuild ${marker}\n${createTableSql({ ...to, name: temp, columns }, 'sqlite')}`,
      `insert into ${q(temp)} (${cols}) select ${cols} from ${q(name)}`,
      `drop table ${q(name)}`,
      `alter table ${q(temp)} rename to ${q(name)}`,
      ...to.indexes.map((i) => indexSql(name, i)),
    ];
  }

  private _indexChanges(table: string, indexes: ReadonlyArray<IndexChange>): ReadonlyArray<string> {
    const sql: Array<string> = [];
    for (const idx of indexes) {
      switch (idx.kind) {
        case 'ADD_INDEX':
          sql.push(
            `create ${idx.index.unique ? 'unique ' : ''}index ${q(idx.index.name)} on ${table} (${idx.index.columns.map(q).join(', ')})${idx.index.predicate ? ` where ${idx.index.predicate}` : ''}`,
          );
          break;
        case 'DROP_INDEX':
          sql.push(`drop index ${q(idx.index.name)}`);
          break;
      }
    }
    return sql;
  }
}
