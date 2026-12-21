import { createHash } from 'node:crypto';
import { asError, diagnostic } from '../diagnostics/error.js';
import type { MigrationCompletion, SqlExecutor } from '../executor.js';

export interface SqlServerRequestLike {
  input(name: string, value: unknown): SqlServerRequestLike;
  batch(sql: string): Promise<{ readonly recordset?: ReadonlyArray<Record<string, unknown>> }>;
  query(sql: string): Promise<{ readonly recordset?: ReadonlyArray<Record<string, unknown>> }>;
}
/** 绑定到单个物理会话的 Request 工厂，绝不绑定未固定的连接池。 */
export interface SqlServerSession {
  request(): SqlServerRequestLike;
}

/**
 * 事务性 DDL 和会话级 application lock 使用同一个固定连接。
 * @see https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-getapplock-transact-sql
 */
export class SqlServerSqlExecutor implements SqlExecutor {
  private _lockHeld = false;
  constructor(
    private readonly _session: SqlServerSession,
    private readonly _schema = 'dbo',
    private readonly _lockTimeoutMs = 10_000,
  ) {}

  async query(
    sql: string,
    params: ReadonlyArray<unknown> = [],
  ): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }> {
    const request = this._session.request();
    for (const [index, value] of params.entries()) request.input(`p${index + 1}`, value);
    return { rows: (await request.query(sql)).recordset ?? [] };
  }

  async executeStatements(
    statements: ReadonlyArray<string>,
    complete?: MigrationCompletion,
  ): Promise<void> {
    await this._session.request().batch('begin transaction');
    try {
      for (const sql of statements) await this._session.request().batch(sql);
      await complete?.(this);
      await this._session.request().batch('commit transaction');
    } catch (e) {
      try {
        await this._session.request().batch('if @@trancount > 0 rollback transaction');
      } catch {
        throw diagnostic('executor_sqlserver_1', asError(e));
      }
      throw diagnostic('executor_sqlserver_2', asError(e));
    }
  }

  async acquireMigrationLock(key: string): Promise<() => Promise<void>> {
    if (this._lockHeld) throw diagnostic('executor_sqlserver_3');
    // app lock 的作用域是数据库；用 schema 而不是本地文件路径标识资源。
    const name = `ts-grm:${createHash('sha256')
      .update(key.startsWith('tgm:') ? JSON.stringify([this._schema, key]) : this._schema)
      .digest('hex')}`;
    const { rows } = await this.query(
      `declare @r int;
      exec @r = sys.sp_getapplock @Resource=@p1, @LockMode='Exclusive', @LockOwner='Session', @LockTimeout=@p2;
      select @r as result`,
      [name, this._lockTimeoutMs],
    );
    if (rows[0]?.result == null || Number(rows[0].result) < 0)
      throw diagnostic('executor_sqlserver_4', Number(rows[0]?.result));
    this._lockHeld = true;
    return async () => {
      if (!this._lockHeld) return;
      await this.query("exec sys.sp_releaseapplock @Resource=@p1, @LockOwner='Session'", [name]);
      this._lockHeld = false;
    };
  }
}
