import { createHash } from 'node:crypto';
import { asError, diagnostic } from '../diagnostics/error.js';
import type { MigrationCompletion, SqlExecutor } from '../executor.js';

export interface MysqlConnectionLike {
  query(sql: string, params?: ReadonlyArray<unknown>): Promise<readonly [unknown, unknown]>;
  execute(sql: string, params: ReadonlyArray<unknown>): Promise<readonly [unknown, unknown]>;
  release(): void;
  destroy(): void;
}
export interface MysqlPoolLike {
  getConnection(): Promise<MysqlConnectionLike>;
}

/**
 * MySQL 的 DDL 会隐式提交，因此绝不能报告失败的迁移「已回滚」。
 * advisory lock 与全部迁移工作必须在同一个会话上：会话丢失时
 * 必须中止迁移，而不是换一个连接池里的连接继续执行。
 * @see https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html
 * @see https://dev.mysql.com/doc/refman/8.4/en/locking-functions.html
 */
export class MysqlSqlExecutor implements SqlExecutor {
  private _locked: MysqlConnectionLike | undefined;
  constructor(
    private readonly _pool: MysqlPoolLike,
    private readonly _lockTimeout = 10,
  ) {}

  private async _prepare(connection: MysqlConnectionLike): Promise<void> {
    // 保留服务器的 sql_mode（尤其是 STRICT_TRANS_TABLES），并让字符串转义规则确定。
    await connection.query(
      "set session sql_mode = concat_ws(',', nullif(@@sql_mode, ''), 'NO_BACKSLASH_ESCAPES')",
    );
  }

  private async _withConnection<T>(
    fn: (connection: MysqlConnectionLike) => Promise<T>,
  ): Promise<T> {
    if (this._locked) return await fn(this._locked);
    const connection = await this._pool.getConnection();
    try {
      await this._prepare(connection);
      return await fn(connection);
    } finally {
      connection.release();
    }
  }

  async query(
    sql: string,
    params?: ReadonlyArray<unknown>,
  ): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }> {
    return await this._withConnection(async (connection) => {
      const [result] = params?.length
        ? await connection.execute(sql, params)
        : await connection.query(sql);
      return { rows: Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [] };
    });
  }

  async dataTransaction(work: MigrationCompletion) {
    await this.executeStatements(['START TRANSACTION'], async (tx) => {
      try {
        await work(tx);
        await tx.query('COMMIT');
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      }
    });
  }
  async executeStatements(
    statements: ReadonlyArray<string>,
    complete?: MigrationCompletion,
  ): Promise<void> {
    await this._withConnection(async (connection) => {
      try {
        for (const sql of statements) await connection.query(sql);
        await complete?.({
          query: async (sql, params) => {
            const [result] = params?.length
              ? await connection.execute(sql, params)
              : await connection.query(sql);
            return {
              rows: Array.isArray(result) ? (result as Array<Record<string, unknown>>) : [],
            };
          },
        });
      } catch (e) {
        throw diagnostic('executor_mysql_1', asError(e));
      }
    });
  }

  async acquireMigrationLock(key: string): Promise<() => Promise<void>> {
    if (this._locked) throw diagnostic('executor_mysql_2');
    const connection = await this._pool.getConnection();
    let name: string;
    try {
      await this._prepare(connection);
      const [result] = await connection.query('select database() as db');
      const db = (result as Array<{ db: string | null }>)[0]?.db;
      if (!db) throw diagnostic('executor_mysql_3');
      // 锁的标识是数据库，而不是本机路径。
      name = `tgm:${createHash('sha256')
        .update(key.startsWith('tgm:') ? JSON.stringify([db, key]) : db)
        .digest('hex')
        .slice(0, 60)}`;
      const [rows] = await connection.query(
        `select get_lock('${name}', ${this._lockTimeout}) as acquired`,
      );
      const acquired = (rows as Array<{ acquired: unknown }>)[0]?.acquired;
      if (Number(acquired) !== 1) {
        throw diagnostic(
          'executor_mysql_4',
          this._lockTimeout,
          acquired == null ? null : Number(acquired),
        );
      }
      this._locked = connection;
    } catch (e) {
      connection.destroy();
      throw e;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      this._locked = undefined;
      try {
        await connection.query(`select release_lock('${name}')`);
        connection.release();
      } catch {
        connection.destroy();
      }
    };
  }
}
