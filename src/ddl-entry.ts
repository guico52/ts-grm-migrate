/**
 * 框架无关的 DDL 子路径：`ts-grm-migrate/ddl`
 *
 * 只导出「纯数据 Schema / Diff → SQL」这一层，不加载迁移引擎：
 * 没有数据库连接、没有模型加载、没有迁移文件 / 历史表、没有进程锁，
 * 也不 import 任何 `node:*` 模块或 `@ts-grm/*`（运行时与类型都不依赖）。
 *
 * 典型用途：运行时根据元数据（租户 / 低代码平台的动态表结构）直接建表，
 * 或在浏览器 / Worker / Deno / Bun 里生成 DDL。
 *
 * ```ts
 * import { PostgresDdlGenerator, emptySchema } from 'ts-grm-migrate/ddl'
 *
 * const sql = new PostgresDdlGenerator().createStatements(schema)
 * ```
 */

export { MysqlDdlGenerator } from './ddl/mysql.js';
export { OracleDdlGenerator } from './ddl/oracle.js';
export { PostgresDdlGenerator } from './ddl/postgres.js';
export { SqliteDdlGenerator } from './ddl/sqlite.js';
export { SqlServerDdlGenerator } from './ddl/sqlserver.js';
export type { DdlContext, DdlGenerator, DdlGeneratorOptions, NativeTableDef } from './ddl.js';
export {
  columnSql,
  constraintName,
  constraintSql,
  createTableSql,
  indexSql,
  onDeleteSql,
  quoteIdentifier,
} from './ddl.js';
export type {
  AlterTable,
  Change,
  ColumnChange,
  ConstraintChange,
  CreateTable,
  DestructiveChange,
  Diff,
  DropTable,
  IndexChange,
} from './diff/types.js';
export type { Differ } from './differ.js';
export { SchemaDiffer } from './differ.js';
export { assessImpact, inspectRisks, planRisks, type Risk } from './planner.js';
export { adaptSchema, checkAdapter, type SchemaAdapter } from './schema/contract.js';
export type {
  CascadeType,
  CheckConstraint,
  Column,
  Constraint,
  ForeignKeyConstraint,
  Index,
  OnDelete,
  PrimaryKeyConstraint,
  Schema,
  Table,
  UniqueConstraint,
} from './schema/model.js';
export { emptySchema } from './schema/model.js';
export {
  fromSnapshot,
  isSchema,
  type SchemaSnapshot,
  SNAPSHOT_FORMAT_VERSION,
  toSnapshot,
} from './snapshot.js';
