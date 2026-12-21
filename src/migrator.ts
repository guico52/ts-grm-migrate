import { validateAllowDropTables } from './config.js';
import { type DataJob, replayRequirements, requireData, runBatches } from './data.js';
import { SqliteDdlGenerator } from './ddl/sqlite.js';
import type { DdlGenerator } from './ddl.js';
import { dependencyGraph, historyState } from './dependencies.js';
import { asError, DiagnosticAggregateError, diagnostic, formatError } from './diagnostics/error.js';
import type { Diff } from './diff/types.js';
import { SchemaDiffer } from './differ.js';
import type { SchemaDrift } from './drift.js';
import { describeDiff } from './drift.js';
import { isConfirmedRollback, type SqlExecutor } from './executor.js';
import type { Introspector } from './introspector.js';
import { acquireProcessLock, waitForLock } from './lock.js';
import { assertFiles } from './manifest.js';
import { checkOwnership, type ProjectScope } from './ownership.js';
import { assertQuery, checkPhases, filePolicy } from './policy.js';
/**
 * Migrator —— 迁移应用器：文件扫描 → 与历史比对 → 按序执行 → 记录。
 *
 * 对应 prisma-engines 的 `apply_migration.rs` 与命令层 `apply_migrations.rs`。
 *
 * 三条路径：
 * - `deploy()`：应用所有未应用的迁移（无交互，部署/CI 用）
 * - `dev()`：introspect → diff → 生成迁移文件 → 应用（开发用）
 * - `push()`：diff 后直接应用，不写迁移文件、不记历史（快速同步）
 *
 * 可靠性（两层锁 + 漂移检测）：
 * - **进程锁文件**（`src/lock.ts`）：同一项目上不允许并发运行多个实例
 * - **数据库 advisory lock**：同一数据库上不允许多机并发迁移（进程锁管不到别的机器）
 * - **checksum 漂移检测**：已应用的迁移文件不得再被修改；历史里有、磁盘上没有的
 *   迁移也拒绝继续（两者都会导致结构不可复现）
 * - **按方言执行迁移**：PG / SQLite 使用事务；MySQL DDL 可能部分生效，失败记入历史
 *
 * 交互层（破坏性操作确认）不在这里 —— `Diff.destructive` 由 CLI 层使用。
 */
import { type RollbackOptions, rollbackPlan } from './rollback.js';
import type { Schema } from './schema/model.js';
import { mappedHistory } from './squash.js';
import type {
  AppliedMigration,
  MigrationFile,
  MigrationFileStore,
  MigrationHistoryStore,
} from './store.js';
import { checksumOf } from './store.js';
import { createTableMatcher, type TablePattern } from './table-filter.js';

export type { SqlExecutor } from './executor.js';
export type { MigrationFile } from './store.js';

import {
  authorizeWrite,
  verifyDatabase,
  type WriteContext,
  type WriteGuards,
  type WriteOperation,
} from './write-policy.js';
export interface MigratorOptions extends WriteGuards {
  readonly project?: ProjectScope;
  readonly checkApproval?: (
    files: readonly MigrationFile[],
    applied: readonly string[],
  ) => Promise<void>;
  readonly source?: WriteContext['source'];
  readonly tenant?: string;
  readonly schema?: string;
  readonly readOnly?: boolean;
  readonly deploymentPolicy?: import('./config.js').MigrateConfig['deploymentPolicy'];
  readonly excludeTables?: ReadonlyArray<TablePattern>;
  /** 默认 false，自动 DDL 跳过删表；仅 true 开启，不影响严格结构检查和已有 SQL。 */
  readonly allowDropTables?: boolean;
  /** 磁盘迁移文件 */
  readonly files: MigrationFileStore;
  /** 数据库迁移历史 */
  readonly history: MigrationHistoryStore;
  /** 语句执行 + 数据库锁 */
  readonly executor: SqlExecutor;
  /** 现状读取（diff 的 from 侧） */
  readonly introspector: Introspector;
  /** diff → 方言 SQL */
  readonly ddl: DdlGenerator;
  /** 从模型推导的目标 schema（ts-grm 侧提供，diff 的 to 侧） */
  targetSchema: () => Promise<Schema>;
  /** 迁移文件目录（dev 生成新迁移时写入） */
  readonly migrationsDir: string;
  /** 进程锁文件路径（通常在项目根） */
  readonly lockPath: string;
  /** 数据库 advisory lock 的 key；默认使用固定资源名，由执行器限定数据库/schema */
  readonly lockRetries?: number;
  readonly lockKey?: string;
  /**
   * 破坏性变更的确认钩子。返回 false 则中止（抛 `MigrationAbortedError`）。
   * CLI 在这里做交互确认。
   *
   * **不传 = 不询问**：`dev()` 与 `push()` 会直接执行允许生成的删列、改列类型等破坏性变更，
   * 不做任何询问；删表还需显式设置 allowDropTables=true。程序化调用应传入此钩子，
   * 或先用 `push({ dryRun: true })` / `dev({ createOnly: true })` 审核 SQL。
   */
  readonly confirm?: (diff: Diff) => Promise<boolean>;
  /** 可选的进度事件，供 CLI 诊断使用。使用方默认不得暴露 SQL。 */
  readonly metrics?: import('./telemetry.js').Metrics;
  readonly onProgress?: (event: MigrationProgress) => void;
  readonly driftLanguage?: 'en' | 'zh-CN';
}

export type MigrationProgress =
  | { readonly kind: 'process-lock'; readonly path: string }
  | { readonly kind: 'database-lock'; readonly key: string }
  | { readonly kind: 'sql'; readonly sql: string }
  | { readonly kind: 'data-condition'; readonly table: string }
  | { readonly kind: 'migration-start' | 'migration-applied'; readonly id: string };

/** 使用者在确认破坏性变更时选择中止 */
export class MigrationAbortedError extends Error {
  constructor() {
    super('Aborted: destructive change was not confirmed');
    this.name = 'MigrationAbortedError';
  }
}

/** `baseline()` 结果 */
export interface BaselineResult {
  readonly migrationId: string;
}

/** `deploy()` 结果 */
export interface DeployResult {
  /** 本次应用的迁移 id（按应用顺序） */
  readonly applied: ReadonlyArray<string>;
  /** 已应用过而跳过的数量 */
  readonly skipped: number;
  /** 应用后的对账结果（空 = 数据库已等于模型；详见 `src/drift.ts`） */
  readonly drift: ReadonlyArray<SchemaDrift>;
}

/** `dev()` 结果 */
export interface DevResult {
  readonly diff: Diff;
  /** 新生成的迁移 id；无变更时为 undefined */
  readonly migrationId: string | undefined;
  readonly applied: boolean;
  readonly drift: ReadonlyArray<SchemaDrift>;
}

/** `push()` 结果 */
export interface PushResult {
  readonly diff: Diff;
  readonly statements: ReadonlyArray<string>;
  readonly drift: ReadonlyArray<SchemaDrift>;
}

/** `status()` 结果 */
export interface MigrationStatus {
  readonly applied: ReadonlyArray<{
    readonly id: string;
    readonly appliedAt: Date;
    readonly failed: boolean;
  }>;
  readonly pending: ReadonlyArray<string>;
}

/** `resolve()` 的动作 */
export type ResolveAction =
  /** 标记为已应用（SQL 已经手工执行过） */
  | 'applied'
  /** 清除失败记录（影响已回退，想重新应用） */
  | 'rolled-back';

export interface ResolveOptions {
  readonly migration: string;
  readonly action: ResolveAction;
}

export class Migrator {
  private readonly _differ: SchemaDiffer;

  constructor(private readonly _options: MigratorOptions) {
    createTableMatcher(_options.excludeTables);
    validateAllowDropTables(_options.allowDropTables);
    this._differ = new SchemaDiffer(_options.ddl.dialect);
  }

  /** 首次接管：生成可重建现状的迁移，仅记录已应用，不执行业务 DDL。 */
  async baseline(options: { readonly name?: string } = {}): Promise<BaselineResult> {
    return await this._withLocks('baseline', false, async () => {
      if ((await this._options.files.listFiles()).length) throw diagnostic('baseline_history');
      const { diff, from } = await this._diffAgainstDatabase();
      if (diff.changes.length)
        throw diagnostic(
          'baseline_drift',
          describeDiff(diff, this._options.driftLanguage)
            .map((d) => `${d.table}: ${d.summary}`)
            .join('; '),
        );
      if (!from.tables.length) throw diagnostic('baseline_empty');
      for (const table of from.tables) {
        if (table.indexes.some((i) => i.unsupported))
          throw diagnostic('baseline_index', table.name);
      }
      // SQLite 原生 TableDef 会丢失模型未管理的默认值等 catalog 属性。
      const ddl =
        this._options.ddl.dialect === 'sqlite' ? new SqliteDdlGenerator() : this._options.ddl;
      const baselineSchema: Schema = {
        tables: from.tables.map((table) => ({
          ...table,
          indexes: table.indexes.filter((index) => !index.implicit),
          // serial 的 nextval 引用旧 sequence；空库重放统一生成 identity。
          columns: table.columns.map((column) =>
            this._options.ddl.dialect === 'postgres' && column.autoIncrement
              ? { ...column, default: undefined }
              : column,
          ),
        })),
      };
      const sql = toSqlFile(ddl.createStatements(baselineSchema));
      // Oracle 无法从 ORA-00942 区分缺表和缺权限，校验结构后先确保历史表存在。
      await this._options.history.ensureTable();
      if ((await this._options.history.listApplied()).length) throw diagnostic('baseline_history');
      const id = generateMigrationId(new Date(), options.name ?? 'baseline');
      const file: MigrationFile = { id, sql, checksum: checksumOf(sql), sortKey: id };
      await this._options.files.write(file);
      // 文件先落盘；记录失败时保留文件，修复后可用 resolve --applied 恢复。
      await this._options.history.recordApplied(file);
      return { migrationId: id };
    });
  }

  async data(input: DataJob | (() => Promise<DataJob>)) {
    return this._withLocks('data', false, async () => {
      const job = typeof input === 'function' ? await input() : input;
      const { files, pending } = await this._validatedHistory();
      // A declared job may run only at its expansion/contract boundary.
      const needs = files.filter((file) => {
        const requirement = filePolicy(file.sql, this._options.ddl.dialect).requiresData;
        if (requirement?.id !== job.id) return false;
        if (requirement.digest !== job.digest) throw diagnostic('data_changed');
        return true;
      });
      if (needs.length && !needs.some((f) => f.id === pending[0]?.id))
        throw diagnostic('data_order', job.id);
      return runBatches(
        this._options.executor,
        this._options.ddl.dialect,
        job,
        this._options.metrics,
      );
    });
  }
  async rollback(options: RollbackOptions) {
    options = { ...options };
    return this._withLocks(options.preview ? undefined : 'rollback', false, async () => {
      const { files, applied } = await this._validatedHistory();

      const plan = await rollbackPlan(
        this._options.migrationsDir,
        this._options.ddl.dialect,
        historyState(
          files,
          applied.map((a) => a.id),
        ).applied,
        options,
        dependencyGraph(files).parents,
      );
      if (!options.preview) await this._checkProject(plan.scripts);
      if (!options.preview) for (const script of plan.scripts) await this._applyOne(script, true);
      return plan;
    });
  }

  /** 应用所有未应用的迁移（deploy 路径，无交互） */
  async deploy(
    preflight?: (
      files: readonly MigrationFile[],
      applied: number,
      ids: readonly string[],
    ) => Promise<void>,
  ): Promise<DeployResult> {
    return await this._withLocks(
      'deploy',
      !preflight && this._options.signedApproval === undefined,
      async () => {
        const { files, pending, applied } = await this._validatedHistory();
        if (dependencyGraph(files).heads.length > 1) throw diagnostic('dag_invalid');

        checkPhases(files.map((f) => filePolicy(f.sql, this._options.ddl.dialect)));
        const jobs = new Map<string, string>();
        for (const file of files) {
          const required = filePolicy(file.sql, this._options.ddl.dialect).requiresData;
          if (!required) continue;
          if (jobs.has(required.id) && jobs.get(required.id) !== required.digest)
            throw diagnostic('data_changed');
          jobs.set(required.id, required.digest);
        }
        await this._checkProject(pending);
        const policy = this._options.deploymentPolicy;
        if (policy) {
          const { reviewFile } = await import('./review.js');
          for (const file of pending) {
            const dialect = this._options.ddl.dialect;
            const { id, checksum, statements } = reviewFile(file, dialect);
            try {
              if (
                (await policy(
                  Object.freeze({
                    version: 1,
                    dialect,
                    id,
                    checksum,
                    statements: Object.freeze(statements),
                  }),
                )) !== true
              )
                throw diagnostic('policy_denied');
            } catch {
              throw diagnostic('policy_denied');
            }
          }
        }
        if (preflight) {
          await preflight(
            files,
            applied.length,
            applied.map((a) => a.id),
          );
        }
        if (pending.length && this._options.signedApproval !== undefined) {
          if (!this._options.checkApproval) throw diagnostic('approval_invalid');
          await this._options.checkApproval(
            files,
            applied.map((a) => a.id),
          );
        }
        if (pending.length && (preflight || this._options.signedApproval !== undefined))
          await this._options.history.ensureTable();
        const appliedNow: Array<string> = [];
        for (const file of pending) {
          await this._applyOne(file);
          appliedNow.push(file.id);
        }
        return {
          applied: appliedNow,
          skipped: files.length - pending.length,
          drift: await this._describeDrift(),
        };
      },
    );
  }

  /**
   * 生成并应用新迁移（dev 路径）。
   * 与数据库无差异时不产生文件；破坏性变更的确认交给 CLI 层（`Diff.destructive`）。
   * `name` 可省略，省略时迁移只用时间戳命名。
   */
  async dev(options: {
    readonly name?: string;
    readonly createOnly?: boolean;
  }): Promise<DevResult> {
    options = { ...options };
    return await this._withLocks(
      options.createOnly ? undefined : 'dev',
      !options.createOnly,
      async () => {
        const { files: existing, pending } = await this._validatedHistory();
        if (pending.length > 0) {
          throw diagnostic('migrator_1', pending.map((f) => f.id).join(', '));
        }
        const { diff, rawDiff, from, to } = await this._diffAgainstDatabase('generate');
        if (diff.changes.length === 0) {
          return {
            diff,
            migrationId: undefined,
            applied: false,
            drift: describeDiff(rawDiff, this._options.driftLanguage),
          };
        }
        const sql = toSqlFile(this._options.ddl.statements(diff, { from, to }));
        this._warnDataConditions(diff);
        if (!options.createOnly) await this._confirmIfNeeded(diff);
        const id = nextMigrationId(existing, options.name ?? '');
        const file: MigrationFile = { id, sql, checksum: checksumOf(sql), sortKey: id };

        await this._options.files.write(file);
        if (options.createOnly) return { diff, migrationId: id, applied: false, drift: [] };
        await this._applyOne(file);
        return { diff, migrationId: id, applied: true, drift: await this._describeDrift() };
      },
    );
  }

  /**
   * 无历史快速同步：diff 后直接应用，不写文件、不记历史（push 路径）。
   *
   * 没有迁移文件可供事后审核或重放；未传 `confirm` 时破坏性变更会被直接执行。
   * `dryRun` 只返回将要执行的 SQL，不修改数据库。
   */
  async push(options: { readonly dryRun?: boolean } = {}): Promise<PushResult> {
    options = { ...options };
    return await this._withLocks(options.dryRun ? undefined : 'push', false, async () => {
      const { pending } = await this._validatedHistory();
      if (pending.length) throw diagnostic('migrator_1', pending.map((f) => f.id).join(', '));
      const { diff, rawDiff, from, to } = await this._diffAgainstDatabase('generate');
      const statements = this._options.ddl.statements(diff, { from, to });
      this._warnDataConditions(diff);
      if (options.dryRun)
        return { diff, statements, drift: describeDiff(rawDiff, this._options.driftLanguage) };
      await this._confirmIfNeeded(diff);
      if (statements.length > 0) {
        for (const sql of statements) this._options.onProgress?.({ kind: 'sql', sql });
        await this._options.executor.executeStatements(statements);
      }
      return { diff, statements, drift: await this._describeDrift() };
    });
  }

  /** Run a read-only inspection under both migration locks. */
  async inspectLocked<T>(inspect: () => Promise<T>) {
    return this._withLocks(undefined, false, inspect);
  }

  /** Validate the same history snapshot used by deploy, without locks or writes. */
  async validate(expected?: readonly MigrationFile[]): Promise<MigrationStatus> {
    const { files, applied, pending } = await this._validatedHistory();
    if (expected) {
      assertFiles(expected, files);
    }
    return this._status(applied, pending);
  }

  /** 保留未校验的状态查询，方便检查失败记录。 */
  async status(): Promise<MigrationStatus> {
    const files = await this._options.files.listFiles();
    const applied = mappedHistory(files, await this._effectiveApplied());
    const appliedIds = new Set(applied.map((a) => a.id));
    return this._status(
      applied,
      files.filter((f) => !appliedIds.has(f.id)),
    );
  }

  private _status(
    applied: ReadonlyArray<AppliedMigration>,
    pending: ReadonlyArray<MigrationFile>,
  ): MigrationStatus {
    return {
      applied: applied.map((a) => ({
        id: a.id,
        appliedAt: a.appliedAt,
        failed: a.failed,
      })),
      pending: pending.map((f) => f.id),
    };
  }

  /**
   * 手工修正迁移状态 —— 失败后的恢复途径。
   *
   * - `applied`：记为已应用（适用于「这条 SQL 我已经手工执行过了」）
   * - `rolled-back`：清除历史记录，让它重新变成待应用（适用于「影响已回退」）
   *
   * 没有这一步，一次失败的迁移会把 deploy / dev 永久卡住 —— `_assertNoFailed`
   * 会一直拒绝，而使用者只能去手工改数据库表。
   */
  async resolve(options: ResolveOptions): Promise<void> {
    return await this._withLocks('resolve', true, async () => {
      const files = await this._options.files.listFiles();
      const file = files.find((f) => f.id === options.migration);
      if (file == null) {
        throw diagnostic('migrator_2', options.migration, this._options.migrationsDir);
      }
      if (options.action === 'applied') {
        await this._options.history.recordApplied(file);
        return;
      }

      const updated = await this._options.history.markRolledBack(options.migration);
      if (!updated) {
        throw diagnostic('migrator_3', options.migration);
      }
    });
  }

  /**
   * 对账：不应用任何东西，只报告当前数据库与模型的差异。
   * 迁移之后调它，可确认数据库真的变成了模型的样子。
   */
  async checkDrift(): Promise<ReadonlyArray<SchemaDrift>> {
    return await this._describeDrift();
  }

  // ---- 内部 ----------------------------------------------------------------

  private async _validatedHistory(): Promise<{
    applied: ReadonlyArray<AppliedMigration>;
    files: ReadonlyArray<MigrationFile>;
    pending: ReadonlyArray<MigrationFile>;
  }> {
    const files = await this._options.files.listFiles();
    const applied = mappedHistory(files, await this._effectiveApplied());
    this._assertNoFailed(applied);
    const appliedById = new Map(applied.map((a) => [a.id, a]));

    // 漂移检测 1：已应用的迁移内容不得再变
    for (const file of files) {
      const record = appliedById.get(file.id);
      if (record != null && record.checksum !== file.checksum) {
        throw diagnostic('migrator_4', file.id, short(record.checksum), short(file.checksum));
      }
    }

    // 漂移检测 2：历史里有、磁盘上没有的迁移
    const fileIds = new Set(files.map((f) => f.id));
    const missing = applied.filter((a) => !fileIds.has(a.id));
    if (missing.length > 0) {
      throw diagnostic('migrator_5', missing.map((m) => m.id).join(', '));
    }

    const graph = dependencyGraph(files);
    if (graph.explicit) {
      const state = historyState(
        files,
        applied.map((a) => a.id),
      );
      return {
        files: graph.files,
        applied: state.applied.map((f) => appliedById.get(f.id)!),
        pending: state.pending,
      };
    }
    let gap: string | undefined;
    for (const file of files) {
      if (!appliedById.has(file.id)) gap ??= file.id;
      else if (gap !== undefined) throw diagnostic('history_order', gap);
    }
    const pending = files.filter((f) => !appliedById.has(f.id));
    return { files, pending, applied };
  }

  /** 再 introspect 一次并与模型对比（空 = 一致） */
  private async _describeDrift(): Promise<ReadonlyArray<SchemaDrift>> {
    return describeDiff((await this._diffAgainstDatabase()).diff, this._options.driftLanguage);
  }

  /**
   * 上次失败的迁移必须先处理：它意味着数据库可能处于半应用状态，
   * 而且失败记录的 checksum 是空的（不能被当成正常应用的迁移做漂移比较）。
   */
  private _assertNoFailed(applied: ReadonlyArray<AppliedMigration>): void {
    const failed = applied.filter((a) => a.failed);
    if (failed.length === 0) {
      return;
    }
    throw diagnostic('migrator_6', failed.map((f) => f.id).join(', '));
  }

  private _warnDataConditions(diff: Diff): void {
    for (const change of diff.changes) {
      if (change.kind !== 'ALTER_TABLE') continue;
      if (
        change.columns.some((c) =>
          c.kind === 'ADD_COLUMN'
            ? !c.column.nullable
            : c.kind === 'ALTER_COLUMN' && c.nullable === false,
        ) ||
        change.constraints.some((c) => c.kind === 'ADD_CONSTRAINT') ||
        change.indexes.some((c) => c.kind === 'ADD_INDEX' && c.index.unique)
      ) {
        this._options.onProgress?.({ kind: 'data-condition', table: change.table });
      }
    }
  }

  /** 有破坏性变更时询问；使用者拒绝则中止 */
  private async _confirmIfNeeded(diff: Diff): Promise<void> {
    const { confirm } = this._options;
    if (confirm == null || diff.destructive.length === 0) {
      return;
    }
    if (!(await confirm(diff))) {
      throw new MigrationAbortedError();
    }
  }

  /** 包一层进程锁 + 数据库锁 */
  private async _withLocks<T>(
    operation: WriteOperation | undefined,
    ensureHistory: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (operation) {
      if (this._options.readOnly) throw diagnostic('policy_denied');
      await authorizeWrite(this._options, {
        operation,
        source: this._options.source ?? 'sdk',
        tenant: this._options.tenant,
        schema: this._options.schema,
        dialect: this._options.ddl.dialect,
      });
    }
    const timed = async <T>(acquire: () => Promise<T>) => {
      const start = performance.now();
      try {
        return await waitForLock(acquire, this._options.lockRetries ?? 0);
      } finally {
        if (this._options.metrics)
          this._options.metrics.lockWaitMs += Math.round(performance.now() - start);
      }
    };
    const lock = await timed(() => acquireProcessLock(this._options.lockPath));
    let releaseDbLock: (() => Promise<void>) | undefined;
    let result!: T;
    let failed = false;
    let failure: unknown;
    try {
      this._options.onProgress?.({ kind: 'process-lock', path: this._options.lockPath });
      const key = this._options.lockKey ?? 'ts-grm-migrate';
      releaseDbLock = await timed(() => this._options.executor.acquireMigrationLock(key));
      this._options.onProgress?.({ kind: 'database-lock', key });
      if (operation) await verifyDatabase(this._options.verifyTarget, this._options.executor);
      if (ensureHistory) await this._options.history.ensureTable();
      result = await fn();
    } catch (error) {
      failed = true;
      failure = error;
    }
    const cleanupErrors: Error[] = [];
    if (releaseDbLock) {
      try {
        await releaseDbLock();
      } catch (error) {
        cleanupErrors.push(asError(error));
      }
    }
    try {
      await lock.release();
    } catch (error) {
      cleanupErrors.push(asError(error));
    }
    if (cleanupErrors.length) {
      const cleanup = cleanupErrors.reduce(
        (left, right) => new DiagnosticAggregateError([left, right], 'lock_cleanup', [left, right]),
      );
      if (failed)
        throw new DiagnosticAggregateError([failure, cleanup], 'lock_cleanup', [
          asError(failure),
          cleanup,
        ]);
      throw cleanup;
    }
    if (failed) throw failure;
    return result;
  }

  private async _checkProject(files: readonly MigrationFile[]) {
    const { project, ddl, introspector, excludeTables, schema } = this._options;
    if (!project || !files.length) return;
    const inbound = new Set<string>();
    await introspector.introspect({
      excludeTables,
      onExcludedReference: (_, name) => inbound.add(name),
    });
    for (const file of files) checkOwnership(project, file.sql, ddl.dialect, schema, inbound);
  }

  private async _applyOne(file: MigrationFile, reverse = false): Promise<void> {
    // 持久化的标记能挺过进程退出、连接丢失和 DDL 隐式提交。
    // failed 同时表示未完成的尝试：只有 resolve 能解除阻塞。
    const language = this._options.driftLanguage ?? 'en';
    const policy = filePolicy(file.sql, this._options.ddl.dialect);
    if (policy.requiresData) {
      const isolated = replayRequirements.get(this._options.executor);
      if (isolated) isolated.add(policy.requiresData.id);
      else
        await requireData(this._options.executor, this._options.ddl.dialect, policy.requiresData);
    }
    this._options.onProgress?.({ kind: 'migration-start', id: file.id });
    await this._options.history.markFailed(
      file.id,
      formatError(diagnostic('migrator_started'), language),
      file.sql,
    );
    this._options.onProgress?.({ kind: 'sql', sql: file.sql });
    try {
      if (!this._options.executor.handlesAssertions)
        await assertQuery(this._options.executor, policy.before, 'before');
      let completed = false;
      await this._options.executor.executeStatements(
        [file.sql],
        async (connection) => {
          if (!this._options.executor.handlesAssertions)
            await assertQuery(connection, policy.after, 'after');
          if (reverse) {
            if (!(await this._options.history.markRolledBack(file.id, connection)))
              throw diagnostic('migrator_3', file.id);
          } else await this._options.history.recordApplied(file, connection);
          completed = true;
        },
        policy,
      );
      if (!completed) throw diagnostic('migrator_7');
      if (this._options.metrics) this._options.metrics.migrations++;
      this._options.onProgress?.({ kind: 'migration-applied', id: file.id });
    } catch (e) {
      const error = asError(e);
      const message = formatError(error, language);
      // 失败要留在历史里：否则下次 deploy 会以为这是全新迁移而重试
      try {
        await this._options.history.markFailed(
          file.id,
          message,
          failureLogs(file, formatError(error, language, true), language, isConfirmedRollback(e)),
        );
      } catch (historyError) {
        throw new DiagnosticAggregateError([e, historyError], 'migrator_record_failure', [
          file.id,
          error,
          asError(historyError),
        ]);
      }
      throw diagnostic('migrator_8', file.id, error);
    }
  }

  /**
   * 当前「已生效」的迁移记录：**排除被标记回滚的**。
   * 被回滚的迁移重新算待应用（`resolve --rolled-back` 的语义），
   * 但它那条记录会保留下来，作为「什么时候回滚过」的审计痕迹。
   */
  private async _effectiveApplied(): Promise<ReadonlyArray<AppliedMigration>> {
    const applied = await this._options.history.listApplied();
    return applied.filter((a) => a.rolledBackAt == null);
  }

  private async _diffAgainstDatabase(mode: 'compare' | 'generate' = 'compare'): Promise<{
    diff: Diff;
    rawDiff: Diff;
    from: Schema;
    to: Schema;
  }> {
    const excluded = createTableMatcher(this._options.excludeTables);
    const references: Array<{ table: string; referencedTable: string }> = [];
    const actual = await this._options.introspector.introspect({
      // 内部历史表按字面名称排除，不把特殊字符解释为 glob。
      excludeTables: [
        ...(this._options.excludeTables ?? []),
        new RegExp(`^${this._options.history.tableName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
      ],
      onExcludedReference: (table, referencedTable) => {
        references.push({ table, referencedTable });
      },
    });
    const models = await this._options.targetSchema();
    if (mode === 'generate' && models.tables.some((t) => t.columns.some((c) => c.renameFrom)))
      throw diagnostic('rename_requires_generate');

    // migrate 自己的记账表不属于业务 schema，必须从现状里剔除：
    // 否则 diff 会把它当成「目标态没有的表」而生成 DROP，
    // 应用迁移时就把历史表删了（实测踩过）。
    const historyTable = this._options.history.tableName;
    for (const table of models.tables) {
      if (table.name === historyTable) throw diagnostic('history_model', table.name);
    }
    // 排除只限定迁移所有权：模型仍可用于查询，但不作为建表或结构变更目标。
    const target = { tables: models.tables.filter((table) => !excluded(table.name)) };
    // 自定义 introspector 可能忽略 options，仍保留过滤与依赖检查。
    for (const table of actual.tables) {
      for (const c of table.constraints) {
        if (c.kind !== 'FOREIGN_KEY') continue;
        if (excluded(table.name))
          references.push({ table: table.name, referencedTable: c.referencedTable });
      }
    }
    for (const table of [...actual.tables, ...target.tables]) {
      if (excluded(table.name) || table.name === historyTable) continue;
      for (const c of table.constraints) {
        if (
          c.kind === 'FOREIGN_KEY' &&
          excluded(c.referencedTable) &&
          !this._options.project?.references?.includes(c.referencedTable)
        )
          throw diagnostic('exclude_reference', table.name, c.referencedTable);
      }
    }
    const business = {
      tables: actual.tables.filter((t) => t.name !== historyTable && !excluded(t.name)),
    };
    const rawDiff = this._differ.diff(business, target);
    const keepTables = mode === 'generate' && this._options.allowDropTables !== true;
    const diff: Diff = keepTables
      ? {
          changes: rawDiff.changes.filter((change) => change.kind !== 'DROP_TABLE'),
          destructive: rawDiff.destructive.filter((change) => change.kind !== 'DROP_TABLE'),
        }
      : rawDiff;
    // 保留表仍是实际 DDL 上下文的一部分，避免改动被引用键时移除外键后不重建。
    const to: Schema = keepTables
      ? {
          tables: [
            ...target.tables,
            ...business.tables.filter(
              (table) => !target.tables.some((model) => model.name === table.name),
            ),
          ],
        }
      : target;
    for (const ref of references) {
      if (diff.changes.some((c) => c.kind !== 'CREATE_TABLE' && c.table === ref.referencedTable))
        throw diagnostic('exclude_reference', ref.table, ref.referencedTable);
    }
    return { diff, rawDiff, from: business, to };
  }
}

/**
 * 迁移 id：UTC 毫秒时间戳 + 名字 slug（`20260911120000000_init`）。
 * 时间戳前缀保证**字典序即时间序**，`sortKey` 直接复用它。
 */
export function generateMigrationId(now: Date, name: string): string {
  const pad = (n: number): string => n.toString().padStart(2, '0');
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}${now.getUTCMilliseconds().toString().padStart(3, '0')}`;
  const slug = name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '_')
    .replaceAll(/^_+|_+$/g, '');
  return slug === '' ? stamp : `${stamp}_${slug}`;
}

/** 语句数组 → 迁移文件内容（语句间空行分隔，统一以分号结尾） */
export function toSqlFile(statements: ReadonlyArray<string>): string {
  const body = statements
    .map((s) => {
      const trimmed = s.trimEnd();
      return trimmed.endsWith(';') ? trimmed : `${trimmed};`;
    })
    .join('\n\n');
  return `${body}\n`;
}

function short(checksum: string): string {
  return checksum.slice(0, 12);
}

/** 失败时写进历史的可读日志（`error` 是摘要，`logs` 是详情） */
function failureLogs(
  file: MigrationFile,
  message: string,
  language: 'en' | 'zh-CN',
  rolledBack: boolean,
): string {
  if (language === 'zh-CN') {
    return [
      `迁移 ${file.id} 执行失败`,
      `时间：${new Date().toISOString()}`,
      `错误：${message}`,
      rolledBack
        ? '执行器已回滚事务。'
        : '非事务型 DDL 可能已部分生效；修正迁移状态前请检查数据库。',
    ].join('\n');
  }
  return [
    `Migration ${file.id} failed`,
    `Time: ${new Date().toISOString()}`,
    `Error: ${message}`,
    rolledBack
      ? 'The executor rolled back the transaction.'
      : 'Non-transactional DDL may have partially applied; inspect the database before resolving the migration.',
  ].join('\n');
}

export function nextMigrationId(
  existing: readonly MigrationFile[],
  name: string,
  now = Date.now(),
) {
  // 新 id 要排在所有已有时间戳之后，即使系统时钟回拨。
  let time = now;
  for (const file of existing) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})?(?:_|$)/.exec(file.id);
    if (match) {
      const previous = Date.UTC(
        +match[1]!,
        +match[2]! - 1,
        +match[3]!,
        +match[4]!,
        +match[5]!,
        +match[6]!,
        +(match[7] ?? 0),
      );
      // 旧的只到秒的 id（含 slug）必须排在新 id 之前。
      time = Math.max(time, previous + (match[7] ? 1 : 1000));
    }
  }
  const id = generateMigrationId(new Date(time), name);
  // An implicit child must sort after all existing files, including named DAG roots.
  const last = existing.reduce((max, f) => (f.id > max ? f.id : max), '');
  if (id > last) return id;
  const prior = /^(.*_tgm_)([0-9]{17})(?:_|$)/.exec(last);
  if (prior) {
    const stamp = String(BigInt(prior[2]!) + 1n);
    if (stamp.length === 17)
      return prior[1]! + (id.slice(0, 17) < stamp ? stamp + id.slice(17) : id);
  }
  return `${last}_tgm_${id}`;
}
