import { SchemaDiffer } from '../differ.js';
import { SqliteIntrospector } from '../introspector/sqlite.js';
import type { Table } from '../schema/model.js';

interface Rebuild {
  name: string;
  source: Table;
  retained: string[];
  managed: string[];
}

import { realpath } from 'node:fs/promises';
import { asError, diagnostic } from '../diagnostics/error.js';
/**
 * SQLite 版 `SqlExecutor`。
 *
 * 只依赖结构接口（`SqliteDatabaseLike`），不 import better-sqlite3 的类型 ——
 * migrate 核心因此不需要把 better-sqlite3 作为运行时依赖，调用方传自己的
 * Database 实例即可。
 *
 * 与 Postgres 版有两处差异：
 *
 * 1. better-sqlite3 是**同步 API**，这里包装成异步以满足 `SqlExecutor`。
 * 2. 文件数据库在整个操作期间（包括 introspect 和生成计划）持有一个
 *    按规范化路径的进程租约；内存数据库不需要外部锁。
 *    程序化调用时应把文件路径作为构造函数的第二个参数传入。
 */
import type { MigrationCompletion, SqlExecutor } from '../executor.js';
import { acquireProcessLock } from '../lock.js';

/** better-sqlite3 的 Database（只声明用到的部分） */
export interface SqliteDatabaseLike {
  /** 原生 better-sqlite3 会暴露数据库文件名。 */
  readonly name?: string;
  prepare(sql: string): SqliteStatementLike;
  /** 执行（可含多条语句的）SQL 文本，不返回行 */
  exec(sql: string): unknown;
}

/** better-sqlite3 的 Statement（只声明用到的部分） */
export interface SqliteStatementLike {
  /** 该语句是否返回行（better-sqlite3 的 Statement.reader） */
  readonly reader: boolean;
  all(...params: ReadonlyArray<unknown>): Array<Record<string, unknown>>;
  run(...params: ReadonlyArray<unknown>): unknown;
}

export class SqliteSqlExecutor implements SqlExecutor {
  constructor(
    private readonly _database: SqliteDatabaseLike,
    private readonly _file: string | undefined = _database.name,
  ) {}

  async query(
    sql: string,
    params?: ReadonlyArray<unknown>,
  ): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }> {
    // pragma 之类的语句也走 prepare，better-sqlite3 同样支持
    const statement = this._database.prepare(sql);
    // 不返回行的语句（insert / update / ddl）用 `all()` 会抛
    // "This statement does not return data"，必须改用 `run()`
    if (!statement.reader) {
      statement.run(...(params ?? []));
      return { rows: [] };
    }
    return { rows: statement.all(...(params ?? [])) };
  }

  async executeStatements(
    statements: ReadonlyArray<string>,
    complete?: MigrationCompletion,
  ): Promise<void> {
    const db = this._database;
    const rebuilds = statements.flatMap((sql) =>
      Array.from(
        sql.matchAll(/^-- tgm:sqlite-rebuild (.+)$/gm),
        (m) => JSON.parse(m[1]!) as Rebuild,
      ),
    );
    const restoreFk =
      rebuilds.length > 0 && !!db.prepare('pragma foreign_keys').all()[0]?.foreign_keys;
    if (restoreFk) db.exec('pragma foreign_keys=off');
    try {
      await this.transaction(statements, rebuilds, complete);
    } finally {
      if (restoreFk) db.exec('pragma foreign_keys=on');
    }
  }

  private async transaction(
    statements: readonly string[],
    rebuilds: Rebuild[],
    complete?: MigrationCompletion,
  ) {
    const db = this._database;
    db.exec(rebuilds.length ? 'begin immediate' : 'begin');
    try {
      const indexes: string[] = [];
      // Offline rename mappings describe the post-rename schema. Apply only the
      // generated rename prefix inside the same rollback boundary before inspection.
      const pending = [...statements];
      if (rebuilds.length && pending[0]) {
        const prefix = pending[0].match(
          /^(?:alter table "(?:[^"]|"")*" rename (?:column "(?:[^"]|"")*" )?to "(?:[^"]|"")*";\s*)+/i,
        )?.[0];
        if (prefix) {
          db.exec(prefix);
          pending[0] = pending[0].slice(prefix.length);
        }
      }
      for (const { name, source, managed, retained } of rebuilds) {
        const columns = source.columns.map((c) => c.name);
        const current = await new SqliteIntrospector({ query: this }).introspect({
          excludeTables: [new RegExp(`^(?!${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$)`)],
        });
        const unexpectedDefault = current.tables[0]?.columns.some(
          (c) =>
            c.default !== undefined &&
            source.columns.find((x) => x.name === c.name)?.default === undefined,
        );
        if (
          current.tables[0]?.indexes.some(
            (i) =>
              !managed.includes(i.name) &&
              (i.unsupported || i.columns.some((col) => !retained.includes(col))),
          ) ||
          unexpectedDefault ||
          new SchemaDiffer('sqlite').diff(current, { tables: [source] }).changes.length
        )
          throw diagnostic('flow_executor_sqlite_1', name);
        const objects = db
          .prepare("select type,name,sql from sqlite_master where tbl_name=? or type='view'")
          .all(name);
        const table = objects.find((o) => o.type === 'table');
        const actual = db.prepare('select name,hidden from pragma_table_xinfo(?)').all(name);
        if (
          !table ||
          /\b(autoincrement|collate|strict|generated|virtual|deferrable|without|conflict)\b/i.test(
            String(table.sql),
          ) ||
          objects.some((o) => o.type === 'trigger' || o.type === 'view') ||
          actual.length !== columns.length ||
          actual.some((c) => c.hidden || !columns.includes(String(c.name)))
        )
          throw diagnostic('flow_executor_sqlite_1', name);
        for (const obj of objects)
          if (obj.type === 'index' && obj.sql && !managed.includes(String(obj.name)))
            indexes.push(String(obj.sql));
      }
      for (const sql of pending) {
        // exec 而非 prepare：迁移文件里往往是整段 SQL 文本（可能含多条语句）
        this._database.exec(sql);
      }
      for (const sql of indexes) db.exec(sql);
      if (rebuilds.length && db.prepare('pragma foreign_key_check').all().length)
        throw diagnostic('flow_executor_sqlite_2');
      await complete?.(this);
      this._database.exec('commit');
    } catch (e) {
      try {
        this._database.exec('rollback');
      } catch (rollbackError) {
        // 回滚失败时不能声称事务已回滚；原始错误与回滚错误一并报告
        throw diagnostic('executor_rollback_unconfirmed', asError(e), asError(rollbackError));
      }
      throw diagnostic('executor_sqlite_1', asError(e));
    }
  }

  async acquireMigrationLock(_key: string): Promise<() => Promise<void>> {
    if (!this._file || this._file === ':memory:') return async () => {};
    const file = await realpath(this._file);
    const lock = await acquireProcessLock(`${file}.tgm-lock`);
    return () => lock.release();
  }
}
