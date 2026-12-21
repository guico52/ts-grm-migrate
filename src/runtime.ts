/**
 * 运行时组装 —— 从 `MigrateConfig` 造出一个可用的 `Migrator`。
 *
 * CLI 与程序化调用共用这一层，这样「命令行能用」和「脚本里能用」走的是同一条路径。
 *
 * 组装链（正是 docs/design.md 里写的那条）：
 *   loadModelFiles(cwd, models)       ← file URL 导入，触发模型注册
 *   registeredEntityManager(cwd)      ← 取回全部 entity
 *   newSqlClient(<方言>Driver(conn), { entityManager })
 *   createSchema(sqlClient)            ← 上游 API，结构在 tableDefs 上（见 vendor 层）
 *   tableDefsToSchema(..., { dialect }) ← 目标态 Schema
 *
 * 方言差异集中在 `createConnection` 与 `assembleRuntime` 的两处分支里；
 * 哪些方言可用由 `src/dialect.ts` 的注册表决定（未实现在装配前就拒掉）。
 */
import path from 'node:path';
import type { DialectName, MigrateConfig } from './config.js';
import { validateAllowDropTables, validateExcludeTables } from './config.js';
import { MysqlDdlGenerator } from './ddl/mysql.js';
import { OracleDdlGenerator } from './ddl/oracle.js';
import { PostgresDdlGenerator } from './ddl/postgres.js';
import { SqliteDdlGenerator } from './ddl/sqlite.js';
import { SqlServerDdlGenerator } from './ddl/sqlserver.js';
import type { DdlGenerator, DdlGeneratorOptions } from './ddl.js';
import { quoteIdentifier } from './ddl.js';
import { diagnostic } from './diagnostics/error.js';
import { dialectInfo, IMPLEMENTED_DIALECT_NAMES } from './dialect.js';
import type { Diff } from './diff/types.js';
import { MysqlSqlExecutor } from './executor/mysql.js';
import type { PgPoolLike } from './executor/postgres.js';
import { PostgresSqlExecutor } from './executor/postgres.js';
import { type SqliteDatabaseLike, SqliteSqlExecutor } from './executor/sqlite.js';
import type { SqlExecutor } from './executor.js';
import { MysqlIntrospector } from './introspector/mysql.js';
import { OracleIntrospector } from './introspector/oracle.js';
import { PostgresIntrospector } from './introspector/postgres.js';
import { SqliteIntrospector } from './introspector/sqlite.js';
import { SqlServerIntrospector } from './introspector/sqlserver.js';
import type { Introspector } from './introspector.js';
import { type MigrationProgress, Migrator } from './migrator.js';
import { modelLoadError } from './model-load-error.js';
import { loadModelFiles } from './model-loader.js';
import { historyName, ownership } from './ownership.js';
import { tableDefsToSchema } from './schema/adapter.js';
import { applyMetadata } from './schema/metadata.js';
import { openOracle, openSqlServer } from './server/connections.js';
import { DatabaseMigrationHistoryStore, FileMigrationStore } from './store.js';
import {
  createSchema,
  MySqlDriver,
  newSqlClient,
  OracleDriver,
  OraclePool,
  PostgresDriver,
  registeredEntityManager,
  type SqlClientImplementor,
  SqliteDriver,
  SqlServerDriver,
  SqlServerPool,
} from './vendor/ts-grm.js';

export interface Runtime {
  readonly migrator: Migrator;
  readonly introspector: Introspector;
  readonly executor: SqlExecutor;
  readonly targetSchema: () => Promise<import('./schema/model.js').Schema>;
  readonly ddl: DdlGenerator;
  /** 释放连接池等资源 */
  close(): Promise<void>;
}

export interface RuntimeOptions {
  readonly lockRetries?: number;
  readonly signed?: (digest: string, actor: string) => Promise<void>;
  readonly source?: import('./write-policy.js').WriteContext['source'];
  readonly tenant?: string;
  readonly frozenTarget?: import('./schema/model.js').Schema;
  /** 只做检查：不初始化 schema，也不写 SQLite 数据库。 */
  readonly readOnly?: boolean;
  /** Startup must not provision schemas before its locked checks. */
  readonly existingSchema?: boolean;
  readonly existingFile?: boolean;
  /**
   * 破坏性变更确认钩子（CLI 传交互式确认）。
   * 不传 = 总是允许：`dev` / `push` 会直接执行破坏性变更，详见 `MigratorOptions.confirm`。
   */
  readonly confirm?: (diff: Diff) => Promise<boolean>;
  /** 可选的诊断事件；SQL 中可能包含字面量数据。 */
  readonly metrics?: import('./telemetry.js').Metrics;
  readonly onProgress?: (event: MigrationProgress) => void;
  readonly driftLanguage?: 'en' | 'zh-CN';
}

/** 默认迁移目录 / 锁文件（相对项目根） */
export const DEFAULT_MIGRATIONS_DIR = './src/ts-grm';
export const DEFAULT_LOCK_PATH = './.ts-grm-migrate.lock';

/**
 * 从配置组装运行时。
 *
 * `cwd` 是项目根：模型路径、迁移目录、锁文件都相对它解析。
 */
export async function createRuntime(
  config: MigrateConfig,
  cwd: string,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  // 方言在装配之前就定死：未实现的直接拒掉，并说清楚上游由谁提供，
  // 而不是等运行到 introspection/执行阶段才炸（见 src/dialect.ts）
  ownership(config);
  validateExcludeTables(config.excludeTables);
  validateAllowDropTables(config.allowDropTables);
  const dialect = config.dialect ?? 'postgres';
  const dialectSupport = dialectInfo(dialect);
  if (!dialectSupport.implemented) {
    throw diagnostic(
      'runtime_1',
      dialect,
      dialectSupport.tsGrmDrivers.join(' / '),
      IMPLEMENTED_DIALECT_NAMES.join(' / '),
    );
  }

  const guarded =
    config.signedApproval !== undefined ||
    config.writePolicy !== undefined ||
    config.verifyTarget !== undefined;
  const connection = await createConnection(
    dialect,
    config,
    cwd,
    options.readOnly ?? false,
    guarded || options.existingSchema,
    guarded || options.existingFile,
  );
  try {
    return await assembleRuntime(
      config,
      cwd,
      guarded ? { ...options, existingSchema: true } : options,
      dialect,
      connection,
    );
  } catch (e) {
    // 组装途中失败必须把连接关掉：close() 只挂在成功返回的 Runtime 上，
    // 若在这里漏掉，连接会一直留在数据库里 —— 反复调用会累积到打满连接，
    // 后续操作全部挂起（实测踩过：PG 上堆积 60 个 idle 连接）。
    await connection.close().catch(() => undefined);
    throw e;
  }
}

/**
 * 方言相关的一次性装配物：连接、执行器、结构读取器、上游 driver。
 * 这三样在各方言间差异最大，集中在这里，`assembleRuntime` 只负责与方言无关的接线。
 */
interface DialectConnection {
  readonly executor: SqlExecutor;
  readonly introspector: Introspector;
  /** 交给 `newSqlClient` 的上游 driver */
  readonly driver: unknown;
  readonly schema?: string;
  close(): Promise<void>;
}

async function createConnection(
  dialect: DialectName,
  config: MigrateConfig,
  cwd: string,
  readOnly: boolean,
  existingSchema = false,
  existingFile = false,
): Promise<DialectConnection> {
  if (dialect === 'sqlite') {
    const database = await openSqlite(config, cwd, readOnly, existingFile);
    const executor = new SqliteSqlExecutor(
      database,
      config.database.file === ':memory:' || !config.database.file
        ? undefined
        : path.resolve(cwd, config.database.file),
    );
    return {
      executor,
      introspector: new SqliteIntrospector({ query: executor }),
      driver: new SqliteDriver(database as never),
      close: async () => {
        database.close();
      },
    };
  }

  if (dialect === 'mysql') {
    if (config.schema != null) throw diagnostic('runtime_2');
    let mysql: typeof import('mysql2/promise');
    try {
      mysql = await import('mysql2/promise');
    } catch {
      throw diagnostic('runtime_3');
    }
    const { connectionString, file: _file, ...settings } = config.database;
    const pool = mysql.createPool(
      connectionString
        ? {
            uri: connectionString,
            multipleStatements: true,
            timezone: 'Z',
            supportBigNumbers: true,
            bigNumberStrings: true,
            connectTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
          }
        : {
            ...settings,
            multipleStatements: true,
            timezone: 'Z',
            supportBigNumbers: true,
            bigNumberStrings: true,
            connectTimeout: DEFAULT_CONNECTION_TIMEOUT_MS,
          },
    );
    const executor = new MysqlSqlExecutor(pool as never);
    try {
      const { rows } = await executor.query(
        'select version() as version, database() as db, @@lower_case_table_names as folding',
      );
      const version = String(rows[0]?.version ?? '');
      const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
      if (/mariadb/i.test(version) || major < 8 || (major === 8 && minor === 0 && patch < 16)) {
        throw diagnostic('runtime_4', version);
      }
      if (!rows[0]?.db) throw diagnostic('runtime_5');
      if (Number(rows[0]?.folding) !== 0) throw diagnostic('runtime_6');
      return {
        executor,
        introspector: new MysqlIntrospector({ query: executor }),
        driver: new MySqlDriver(pool as unknown as ConstructorParameters<typeof MySqlDriver>[0]),
        close: () => pool.end(),
      };
    } catch (error) {
      await pool.end();
      throw error;
    }
  }
  if (dialect === 'mssql') {
    const schema = config.schema ?? 'dbo';
    const connection = await openSqlServer(config.database, schema, readOnly || existingSchema);
    return {
      ...connection,
      introspector: new SqlServerIntrospector({
        query: connection.executor,
        schema: connection.schema,
      }),
      driver: new SqlServerDriver(
        new SqlServerPool({ server: config.database.host ?? 'localhost' }),
      ),
    };
  }
  if (dialect === 'oracle') {
    const connection = await openOracle(config.database, config.schema);
    return {
      ...connection,
      introspector: new OracleIntrospector({
        query: connection.executor,
        schema: connection.schema,
      }),
      driver: new OracleDriver(new OraclePool({ user: config.database.user })),
    };
  }
  if (dialect !== 'postgres') throw diagnostic('runtime_7', dialect);

  // postgres
  const pool = await createPool(config);
  const executor = new PostgresSqlExecutor(pool);
  return {
    executor,
    introspector: new PostgresIntrospector({
      query: executor,
      schema: config.schema ?? 'public',
    }),
    driver: new PostgresDriver(pool as unknown as ConstructorParameters<typeof PostgresDriver>[0]),
    close: async () => {
      await pool.end();
    },
  };
}

/** 与方言无关的接线：迁移文件、历史表、模型加载、DDL 生成器 */
async function assembleRuntime(
  config: MigrateConfig,
  cwd: string,
  options: RuntimeOptions,
  dialect: DialectName,
  connection: DialectConnection,
): Promise<Runtime> {
  const { executor, introspector, driver } = connection;
  const migrationsDir = path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  const lockPath = path.resolve(cwd, config.lockPath ?? DEFAULT_LOCK_PATH);
  const schema = connection.schema ?? config.schema ?? 'public';

  if (dialect === 'postgres') {
    // 非 public 时确保目标 schema 存在（幂等）：search_path 指向不存在的 schema
    // 会让后续每一条未限定表名的语句都失败
    if (schema !== 'public' && !options.readOnly && !options.existingSchema) {
      await executor.executeStatements([`create schema if not exists ${quoteIdentifier(schema)}`]);
    }
  } else if (dialect !== 'mssql' && dialect !== 'oracle' && schema !== 'public') {
    // SQLite 没有 schema 概念（只有 main / attached）。显式配了别的名字说明
    // 使用者的预期与方言不符，宁可报错也不要静默忽略。
    throw diagnostic('runtime_8', dialect, schema);
  }

  const tools = modelTools(config, cwd, dialect, schema, driver);
  const ddl = tools.ddl;
  const targetSchema = options.frozenTarget
    ? async () => options.frozenTarget!
    : tools.targetSchema;
  const migrator = new Migrator({
    lockRetries: options.lockRetries,
    metrics: options.metrics,
    signedApproval: config.signedApproval,
    checkApproval: config.signedApproval
      ? async (files, applied) => {
          const { verifyApproval } = await import('./approval.js');
          const { deploymentGuard } = await import('./workflow.js');
          const { manifestPath } = await import('./manifest.js');
          const scope = config.signedApproval!;
          const { digest, expiresAt } = await verifyApproval(scope, cwd);
          const guard = deploymentGuard(
            config,
            cwd,
            runtime,
            manifestPath(cwd, scope.planFile),
            digest,
            async (actual) => {
              if (actual !== digest) throw diagnostic('approval_invalid');
            },
          );
          await guard(files, applied.length, applied);
          await options.signed?.(digest, scope.actor);
          if (expiresAt <= Date.now()) throw diagnostic('approval_invalid');
        }
      : undefined,
    deploymentPolicy: config.deploymentPolicy,
    writePolicy: config.writePolicy,
    verifyTarget: config.verifyTarget,
    source: options.source,
    tenant: options.tenant,
    schema: config.schema,
    readOnly: options.readOnly,
    files: new FileMigrationStore(migrationsDir, dialect),
    history: new DatabaseMigrationHistoryStore({
      executor,
      dialect,
      schema,
      table: historyName(config),
    }),
    executor,
    introspector,
    ddl,
    targetSchema,
    migrationsDir,
    lockPath,
    excludeTables: ownership(config),
    project: config.project,
    lockKey: config.project ? `tgm:${config.project.id}` : undefined,
    allowDropTables: config.allowDropTables,
    ...(options.confirm != null ? { confirm: options.confirm } : {}),
    ...(options.onProgress != null ? { onProgress: options.onProgress } : {}),
    ...(options.driftLanguage != null ? { driftLanguage: options.driftLanguage } : {}),
  });

  const runtime: Runtime = {
    migrator,
    introspector,
    executor,
    targetSchema,
    ddl,
    close: () => connection.close(),
  };
  return runtime;
}

/** 连接池：查询 / 借连接 + 释放 */
interface ManagedPool extends PgPoolLike {
  on(event: 'error', callback: (error: Error) => void): void;
  end(): Promise<void>;
}

/**
 * 建连接池。pg 是**可选** peer 依赖：只有 postgres 方言才需要它，
 * 因此放在这里动态 import，缺失时给可操作的提示而不是模块解析崩溃。
 */
/**
 * 连接建立（含主机名解析）的默认上限。
 * 主机名解析偶发卡住时，pg 会无限等待；有上限才能报错而非挂死。
 */
const DEFAULT_CONNECTION_TIMEOUT_MS = 15_000;

async function createPool(config: MigrateConfig): Promise<ManagedPool> {
  let Pool: new (config: unknown) => ManagedPool;
  try {
    const pg = (await import('pg')) as unknown as {
      Pool: new (config: unknown) => ManagedPool;
    };
    Pool = pg.Pool;
  } catch {
    throw diagnostic('runtime_9');
  }

  const poolConfig: Record<string, unknown> = {
    // 连接建立（含主机名解析）必须有上限。主机名解析偶发卡住时（实测
    // systemd-resolved 抖动），pg 的 pool.connect() 会无限等待，
    // 表现为 CLI 静默挂死到外层超时 —— 加了上限才会快速报错。
    connectionTimeoutMillis: DEFAULT_CONNECTION_TIMEOUT_MS,
    ...config.database,
  };
  const schema = config.schema;
  if (schema != null && schema !== 'public') {
    // 让整个会话默认落在目标 schema。迁移 SQL 不带 schema 前缀，
    // 因此只把 schema 告诉 introspector 而不作用于执行侧，会导致
    // 「读 A schema、写 B schema」（实测踩过）。
    const existing = typeof poolConfig['options'] === 'string' ? `${poolConfig['options']} ` : '';
    poolConfig['options'] = `${existing}-c search_path=${schema}`;
  }
  const pool = new Pool(poolConfig);
  // pg already removes broken idle clients. Active clients report through the executor.
  pool.on('error', () => {});
  return pool;
}

/**
 * 打开 SQLite 库文件。better-sqlite3 是**可选** peer 依赖（同 pg 的处理方式）：
 * 只有 sqlite 方言才需要它，因此动态 import 并给可操作的提示。
 */
async function openSqlite(
  config: MigrateConfig,
  cwd: string,
  readOnly: boolean,
  existingFile = false,
): Promise<SqliteDatabaseLike & { close(): void }> {
  let Database: new (
    file: string,
    options?: { readonly: boolean; fileMustExist: boolean },
  ) => SqliteDatabaseLike & { close(): void };
  try {
    const mod = (await import('better-sqlite3')) as unknown as {
      default: new (
        file: string,
        options?: { readonly: boolean; fileMustExist: boolean },
      ) => SqliteDatabaseLike & { close(): void };
    };
    Database = mod.default;
  } catch {
    throw diagnostic('runtime_10');
  }
  // 相对项目根解析（":memory:" 这类特殊值原样传）
  const file = config.database.file ?? ':memory:';
  return new Database(
    file === ':memory:' ? file : path.resolve(cwd, file),
    (readOnly || existingFile) && file !== ':memory:'
      ? { readonly: readOnly, fileMustExist: true }
      : undefined,
  );
}

// Offline generation uses only driver type mapping. No connection, pool or driver package is opened.
export function offlineTools(config: MigrateConfig, cwd: string) {
  const dialect = config.dialect ?? 'postgres';
  const schema =
    config.schema ??
    (dialect === 'mssql'
      ? 'dbo'
      : dialect === 'oracle'
        ? config.database.user?.toUpperCase()
        : 'public');
  if (!schema) throw diagnostic('flow_runtime_1');
  const drivers = {
    sqlite: SqliteDriver,
    postgres: PostgresDriver,
    mysql: MySqlDriver,
    mssql: SqlServerDriver,
    oracle: OracleDriver,
  };
  const driver = new drivers[dialect](undefined as never);
  return modelTools(config, cwd, dialect, schema, driver);
}

function modelTools(
  config: MigrateConfig,
  cwd: string,
  dialect: DialectName,
  schema: string,
  driver: unknown,
) {
  // 延迟到 targetSchema 首次读取时导入模型，status/resolve 不触发模型加载。
  const entityManager = registeredEntityManager(cwd);
  let modelsLoaded: Promise<void> | undefined;
  const sqlClient = newSqlClient(driver as never, {
    entityManager,
  }) as unknown as SqlClientImplementor;

  // SQLite 重建表需要**目标态** TableDef 与 driver（diff 反推不出完整表结构），
  // 而它们只在 targetSchema() 里才拿得到 —— 所以把这个 options 对象交给生成器
  // 持有，在那里回填。Postgres 不需要，留空即可。
  const ddlOptions: DdlGeneratorOptions = {};
  const ddl: DdlGenerator =
    dialect === 'sqlite'
      ? new SqliteDdlGenerator(ddlOptions)
      : dialect === 'mysql'
        ? new MysqlDdlGenerator()
        : dialect === 'mssql'
          ? new SqlServerDdlGenerator(schema)
          : dialect === 'oracle'
            ? new OracleDdlGenerator(schema)
            : new PostgresDdlGenerator();

  const targetSchema = async () => {
    let tableDefs: Awaited<ReturnType<typeof createSchema>>;
    try {
      modelsLoaded ??= loadModelFiles(cwd, config.models);
      await modelsLoaded;
      tableDefs = await createSchema(sqlClient);
    } catch (e) {
      throw modelLoadError(e);
    }
    ddlOptions.tableDefs = new Map(tableDefs.map((t) => [t.name, t]));
    ddlOptions.driver = sqlClient.driver;
    return applyMetadata(tableDefsToSchema(tableDefs, sqlClient.driver, { dialect }), config);
  };
  return { ddl, targetSchema };
}
