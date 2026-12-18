/**
 * SQL 执行能力 —— migrator 的数据库交互面。
 *
 * 在 `SqlQueryable`（只读查询）之上补两件事：事务内执行语句、迁移互斥锁。
 * 方言实现见 `src/executor/`。
 */
import type { DiagnosticKey } from './diagnostics/catalog.js';
import { DiagnosticError } from './diagnostics/error.js';
import type { SqlQueryable } from './sql.js';

export type MigrationCompletion = (connection: SqlQueryable) => Promise<void>;

export interface SqlExecutor extends SqlQueryable {
  dataTransaction?(work: MigrationCompletion): Promise<void>;
  /** Execute both policy assertions under the connection's file-scoped settings. */
  readonly handlesAssertions?: boolean;
  /**
   * 按序执行语句，失败时抛出带上下文的错误。
   * 支持事务 DDL 的方言整体回滚；MySQL 等隐式提交方言必须明确报告可能部分生效。
   * complete 必须使用同一连接调用，支持事务 DDL 时必须在 COMMIT 前完成。
   */
  executeStatements(
    statements: ReadonlyArray<string>,
    complete?: MigrationCompletion,
    policy?: import('./policy.js').FilePolicy,
  ): Promise<void>;

  /**
   * 获取迁移互斥锁（PG 用 advisory lock），阻止其他 migrate 实例并发执行；
   * 返回解锁函数（幂等）。
   *
   * 与进程锁文件互补：进程锁保护本地项目（多终端），数据库锁保护同一数据库
   * （多机部署时进程锁无效）。
   */
  acquireMigrationLock(key: string): Promise<() => Promise<void>>;
}

/** 执行器已确认事务回滚时抛出的诊断；其余失败一律按「可能已部分生效」处理。 */
const CONFIRMED_ROLLBACK: ReadonlySet<DiagnosticKey> = new Set([
  'executor_postgres_1',
  'executor_sqlite_1',
  'executor_sqlserver_2',
]);

/** 判断 `executeStatements` 抛出的错误是否已确认事务回滚。自定义执行器的错误一律视为未确认。 */
export function isConfirmedRollback(error: unknown): boolean {
  return error instanceof DiagnosticError && CONFIRMED_ROLLBACK.has(error.key);
}
