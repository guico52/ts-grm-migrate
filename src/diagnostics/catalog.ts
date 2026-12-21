/** 成对的中英诊断模板。路径、SQL、标识符等取值不做翻译。 */
export const diagnostics = {
  approval_invalid: {
    en: 'A valid deploy approval and a trusted target check are required.',
    'zh-CN': '请提供有效的部署签名审批和可信目标检查。',
  },
  audit_invalid: {
    en: 'Cannot verify or append the audit log. Check the trusted digest and inspect the database before retrying.',
    'zh-CN': '无法验证或追加审计日志，请核对可信摘要，重试前检查数据库。',
  },
  reverse_manual: {
    en: 'Manual rollback required. Use adjacent snapshots and an isolated target.',
    'zh-CN': '需要手工回退。请检查相邻快照和隔离目标。',
  },
  phase_order: {
    en: 'Check phase order, before/after assertions and the backfill job.',
    'zh-CN': '请检查阶段顺序、前后断言及回填任务。',
  },
  dag_conflict: {
    en: 'Conflicting branch snapshots or missing common base. Reconcile manually.',
    'zh-CN': '分支快照冲突或缺少共同基线，请人工核对。',
  },
  dag_invalid: {
    en: 'Invalid dependency graph. Check parents, cycles and unmerged heads.',
    'zh-CN': '请检查迁移父节点、循环或尚未合并的分支。',
  },
  rollout_retry: {
    en: 'Inspect incomplete tenants before explicit retry.',
    'zh-CN': '请先核对未完成的租户，再显式重试。',
  },
  rollout_invalid: {
    en: 'Check rollout limits, targets, plan and journal.',
    'zh-CN': '请核对部署批次、目标、计划和恢复记录。',
  },
  fleet_invalid: {
    en: 'Specify configured tenant names, bounded concurrency and a valid canary size.',
    'zh-CN': '请指定配置内的租户、并发上限和灰度批数。',
  },
  policy_denied: {
    en: 'Deployment policy rejected the migration. Review the configured policy.',
    'zh-CN': '部署策略拒绝了迁移，请复核配置。',
  },
  report_path: {
    en: 'Use a new .html graph or .sarif report path.',
    'zh-CN': '请指定新的 .html 图表或 .sarif 报告路径。',
  },
  adapter_invalid: {
    en: 'Adapter contract violation. Check version, references and deterministic output.',
    'zh-CN': '适配器契约校验失败，请检查版本、引用和输出一致性。',
  },
  init_invalid: {
    en: 'Choose a supported dialect and a directory without existing configuration or starter files.',
    'zh-CN': '请选择支持的方言，目录中不能存在配置或同名示例文件。',
  },
  squash_invalid: {
    en: 'Invalid squash boundary, policy or incomplete legacy prefix. Finish the original history first.',
    'zh-CN': '压缩边界、策略无效或旧前缀未完整应用，请先用旧历史执行完前缀。',
  },
  bundle_invalid: {
    en: 'Bundle requires a fresh directory, safe file names and installed runtime dependencies.',
    'zh-CN': '部署包需要新目录、安全文件名和已安装的运行时依赖。',
  },
  native_unsupported: {
    en: 'Unsafe or unsupported native object {0}. Review manual SQL.',
    'zh-CN': '原生对象 {0} 不支持自动变更，请审查手写 SQL。',
  },
  branch_invalid: {
    en: 'Check --other, --unpublished and replay order before creating a draft.',
    'zh-CN': '请核对 --other、--unpublished 和重放顺序后再创建草稿。',
  },
  data_changed: {
    en: 'Script or dependency lock changed. Restore the pinned inputs before resuming.',
    'zh-CN': '脚本或依赖锁文件已变动，请恢复原始输入后再继续。',
  },
  data_order: {
    en: 'Run job {0} only when its dependent migration is next. Check tgm status.',
    'zh-CN': '仅在下一条待部署迁移依赖任务 {0} 时运行该任务，请检查 tgm status。',
  },
  data_required: {
    en: 'Complete data job {0} with the required digest before deploying this file. Check tgm_progress and retry deploy.',
    'zh-CN': '请核对 tgm_progress，按指定摘要完成数据任务 {0} 后重新部署此文件。',
  },
  data_invalid: {
    en: 'Expected a TypeScript batch, pinned lockfile and advancing integer cursor.',
    'zh-CN': '需要 TypeScript 批处理、锁文件及递增整数游标。',
  },
  rollback_digest: {
    en: 'Preview first and supply the reviewed --digest.',
    'zh-CN': '请先预览并传入已确认的 --digest。',
  },
  rollback_missing: {
    en: 'Missing or empty rollback script for {0}.',
    'zh-CN': '缺少 {0} 的回退脚本或脚本为空。',
  },
  rollback_range: {
    en: 'Select a nonempty applied suffix with --steps or --to.',
    'zh-CN': '请用 --steps 或 --to 指定非空的已应用尾段。',
  },
  draft_invalid: {
    en: 'Invalid or stale draft. Generate a fresh draft on the current history.',
    'zh-CN': '草稿无效或已过期。请基于当前历史重新生成草稿。',
  },
  plan_path: {
    en: 'Use a new .json plan path with plan --pending, verify --plan or deploy --require-plan.',
    'zh-CN': '请为 plan --pending、verify --plan 或 deploy --require-plan 指定 .json 清单路径。',
  },
  plan_changed: {
    en: 'Invalid or stale review plan. Regenerate and verify the pending plan.',
    'zh-CN': '审查清单无效或已过期。请重新生成待执行清单并验证。',
  },
  plan_risk: {
    en: 'Review pending SQL before passing --accept-risk {0}.',
    'zh-CN': '请先审查待执行 SQL，再传入 --accept-risk {0}。',
  },
  rehearsal_invalid: {
    en: 'Use a historical base, an isolated target, nonempty sample data and a single SELECT assertion.',
    'zh-CN': '请指定历史基线、隔离目标、非空样本和单条 SELECT 断言。',
  },
  startup_target: {
    en: 'Startup database identity verification failed.',
    'zh-CN': '启动数据库身份验证未通过。',
  },
  startup_drift: {
    en: 'Schema drift after startup deployment. Inspect committed history and database before retrying.',
    'zh-CN': '启动迁移后存在结构差异，请先检查已提交历史和数据库再重试。',
  },
  plan_drift: {
    en: 'Database differs from the applied snapshot. Inspect tgm diff before deployment.',
    'zh-CN': '数据库与已应用快照不符。请先运行 tgm diff 核对。',
  },
  flow_checkpoints_1: { en: 'No migration to snapshot.', 'zh-CN': '没有可建立快照的迁移。' },
  flow_checkpoints_2: {
    en: 'Conflicting migration parent at {0}: expected {1}, found {2}. Rebase unpublished changes.',
    'zh-CN': '迁移 {0} 的父项冲突，预期为 {1}，实际为 {2}。请重新生成尚未发布的变更。',
  },
  flow_checkpoints_3: {
    en: 'Invalid snapshot for {0} (version, ID, dialect or digest).',
    'zh-CN': '迁移 {0} 的快照版本、ID、方言或摘要无效。',
  },
  flow_checkpoints_4: {
    en: 'Migration SQL differs from snapshot at {0}. Verify the reviewed changes before regenerating.',
    'zh-CN': '迁移 {0} 的 SQL 与快照不一致，请先审核变更再重新生成。',
  },
  flow_schema_metadata_1: {
    en: 'Unknown metadata table: {0}',
    'zh-CN': '找不到元数据对应的表 {0}。',
  },
  flow_schema_metadata_2: {
    en: 'Invalid model index: {0}.{1}',
    'zh-CN': '模型索引 {0}.{1} 无效。',
  },
  flow_schema_metadata_3: {
    en: 'Partial model indexes require PostgreSQL or SQLite.',
    'zh-CN': '仅 PostgreSQL 和 SQLite 可声明部分索引。',
  },
  flow_schema_metadata_4: {
    en: 'Unsupported column comment: {0}.{1}',
    'zh-CN': '不支持该列注释 {0}.{1}。',
  },
  flow_ddl_sqlite_1: { en: 'Unsafe SQLite rebuild: {0}', 'zh-CN': '无法安全重建 SQLite 表 {0}。' },
  sqlite_replay_external: {
    en: 'SQLite memory replay refuses ATTACH and VACUUM in {0}.',
    'zh-CN': 'SQLite 内存重放拒绝 {0} 中的 ATTACH 和 VACUUM。',
  },
  flow_replay_1: { en: 'Replay requires an empty database.', 'zh-CN': '重放需要空数据库。' },
  flow_replay_2: {
    en: 'SQLite verify requires --target memory. Existing files are never accepted.',
    'zh-CN': 'SQLite 验证仅允许 --target memory，不接受现有文件。',
  },
  flow_replay_3: {
    en: 'Server verify requires --target podman or --target docker.',
    'zh-CN': '服务端验证需要 --target podman 或 --target docker。',
  },
  flow_replay_4: { en: 'Unexpected container ID.', 'zh-CN': '容器 ID 异常。' },
  flow_replay_5: {
    en: 'Expected a loopback port for replay.',
    'zh-CN': '重放容器须使用本机回环端口。',
  },
  flow_replay_6: {
    en: 'Replay container did not become ready.',
    'zh-CN': '等待重放容器启动超时。',
  },
  flow_replay_7: {
    en: 'Set a dedicated Oracle application schema.',
    'zh-CN': '请配置专用 Oracle 应用 schema。',
  },
  flow_policy_1: {
    en: 'Invalid or duplicate tgm migration directive.',
    'zh-CN': '迁移指令无效或重复。',
  },
  flow_policy_2: {
    en: 'Migration assertions require one SELECT without a semicolon.',
    'zh-CN': '断言应为不带分号的单条 SELECT。',
  },
  flow_policy_3: { en: 'Unsupported {0} directive for {1}', 'zh-CN': '{1} 不支持 {0} 指令。' },
  flow_policy_4: {
    en: 'Timeout must use ms, s or m units.',
    'zh-CN': '超时单位必须是 ms、s 或 m。',
  },
  flow_policy_5: { en: 'Invalid timeout range.', 'zh-CN': '超时超出有效范围。' },
  flow_policy_6: { en: 'Invalid migration directive: {0}', 'zh-CN': '迁移指令 {0} 无效。' },
  flow_policy_7: {
    en: 'Migration {0} assertion failed. Expected one row with ok=1.',
    'zh-CN': '迁移 {0} 断言失败，预期单行且 ok=1。',
  },
  flow_store_1: {
    en: 'Invalid or duplicate migration ID: {0}',
    'zh-CN': '迁移 ID {0} 无效或重复。',
  },
  flow_store_2: { en: 'Orphan snapshot: {0}', 'zh-CN': '快照 {0} 缺少对应 SQL。' },
  flow_executor_sqlite_1: {
    en: 'Unsupported objects or column drift during SQLite rebuild: {0}',
    'zh-CN': 'SQLite 重建时检测到不支持的对象或列漂移 {0}。',
  },
  flow_executor_sqlite_2: {
    en: 'SQLite foreign key check failed.',
    'zh-CN': 'SQLite 外键检查失败。',
  },
  flow_workflow_1: { en: 'Reserved migration table name.', 'zh-CN': '不能使用迁移历史表名称。' },
  flow_workflow_2: {
    en: 'Excluded reference: {0} → {1}',
    'zh-CN': '存在跨管理范围引用 {0} → {1}。',
  },
  flow_workflow_3: { en: 'Invalid option --{0} for {1}', 'zh-CN': '命令 {1} 不支持 --{0}。' },
  flow_workflow_4: { en: 'create requires --name.', 'zh-CN': 'create 需要 --name。' },
  flow_workflow_5: {
    en: 'Cannot append in timestamp order.',
    'zh-CN': '无法按时间戳顺序追加迁移。',
  },
  flow_workflow_6: { en: 'Missing base snapshot.', 'zh-CN': '缺少基础快照。' },
  flow_workflow_7: {
    en: 'Plan includes disabled table drops. Review excludeTables.',
    'zh-CN': '计划中有禁止删除的表，请检查 excludeTables。',
  },
  flow_workflow_8: {
    en: '--from requires --preview and a snapshot ID.',
    'zh-CN': '--from 需要同时指定 --preview 和快照 ID。',
  },
  flow_workflow_9: {
    en: 'Missing base snapshot. Run verify --init-snapshot on the matching revision.',
    'zh-CN': '缺少基础快照，请在对应版本运行 verify --init-snapshot。',
  },
  flow_workflow_10: {
    en: 'Automatic table deletion is disabled. Review the model and allowDropTables.',
    'zh-CN': '未开启自动删表，请检查模型与 allowDropTables。',
  },
  flow_workflow_11: {
    en: 'No SQL generated for changed schema.',
    'zh-CN': '结构有变化但未生成 SQL。',
  },
  flow_workflow_12: {
    en: 'Cannot append after non-timestamp migration {0}',
    'zh-CN': '无法在不使用时间戳的迁移 {0} 后追加。',
  },
  flow_workflow_13: {
    en: 'No snapshot for applied migration {0}',
    'zh-CN': '已应用的迁移 {0} 没有快照。',
  },
  flow_workflow_14: {
    en: 'Missing head snapshot. Run verify --init-snapshot.',
    'zh-CN': '最新迁移缺少快照，请运行 verify --init-snapshot。',
  },
  flow_runtime_1: {
    en: 'Offline Oracle generation requires schema or database.user.',
    'zh-CN': 'Oracle 离线生成需要 schema 或 database.user。',
  },
  flow_rename_1: { en: 'Invalid rename identifier.', 'zh-CN': '重命名标识符无效。' },
  rename_requires_generate: {
    en: 'Use generate and deploy for configured renames.',
    'zh-CN': '配置了重命名映射，请使用 generate 和 deploy。',
  },
  flow_rename_2: { en: 'Ambiguous rename: {0} → {1}', 'zh-CN': '重命名存在歧义 {0} → {1}。' },
  flow_rename_3: {
    en: 'Rename with expressions requires reviewed SQL.',
    'zh-CN': '涉及表达式的重命名需要手工审核 SQL。',
  },
  flow_rename_4: { en: 'Interactive rename requires a TTY.', 'zh-CN': '交互重命名需要终端。' },
  flow_rename_5: {
    en: 'Choose an explicit rename candidate.',
    'zh-CN': '请明确选择一个候选名称。',
  },
  flow_pull_1: { en: 'Manual name mapping required: {0}', 'zh-CN': '需要手工映射名称 {0}。' },
  flow_pull_2: { en: 'Unmapped column type: {0} {1}', 'zh-CN': '未映射的列类型 {0} {1}。' },
  flow_pull_3: { en: 'Ambiguous model name: {0}', 'zh-CN': '模型名称 {0} 存在歧义。' },
  flow_pull_4: {
    en: 'Manual primary key mapping required: {0}',
    'zh-CN': '表 {0} 需要手工映射主键。',
  },
  flow_pull_5: {
    en: 'Review ambiguous or out-of-scope relationship: {0}.{1} → {2}',
    'zh-CN': '请复核存在歧义或超出范围的关联 {0}.{1} → {2}。',
  },
  flow_pull_6: { en: 'Ambiguous property: {0}.{1}', 'zh-CN': '属性 {0}.{1} 存在歧义。' },
  flow_pull_7: {
    en: 'Expected --tables list or --schema name.',
    'zh-CN': '请提供 --tables 列表或 --schema 名称。',
  },
  flow_pull_8: { en: 'Missing or excluded table: {0}', 'zh-CN': '表 {0} 不存在或已排除。' },
  flow_pull_9: { en: 'No tables selected.', 'zh-CN': '没有选中表。' },
  flow_pull_10: { en: '--out requires a file path.', 'zh-CN': '--out 需要文件路径。' },
  flow_pull_11: {
    en: 'Refusing to replace custom or edited code.',
    'zh-CN': '拒绝覆盖自定义或编辑过的代码。',
  },
  flow_pull_12: { en: 'Output changed during pull.', 'zh-CN': 'pull 期间目标文件已变化。' },

  pg_restore_failed: {
    en: 'Migration failed ({0}) and timeout restoration failed ({1}).',
    'zh-CN': '迁移失败（{0}），恢复超时设置失败（{1}）。',
  },
  model_relative_path: {
    en: 'Model path {0} must be relative to the project root and start with ./ or ../.',
    'zh-CN': '模型路径 {0} 必须相对于项目根目录，并以 ./ 或 ../ 开头。',
  },
  allow_drop_tables_config: {
    en: 'allowDropTables must be a boolean (true or false).',
    'zh-CN': 'allowDropTables 必须为布尔值（true 或 false）。',
  },
  exclude_config: {
    en: 'excludeTables must be an array of non-empty glob strings without null bytes, or RegExp objects.',
    'zh-CN': 'excludeTables 必须为 glob 字符串或 RegExp 组成的数组；字符串不能为空或包含空字符。',
  },
  exclude_regex_flags: {
    en: 'excludeTables RegExp {0} must not use stateful g or y flags.',
    'zh-CN': 'excludeTables 中的正则 {0} 不能使用有状态的 g 或 y flags。',
  },
  exclude_glob_negation: {
    en: 'excludeTables glob {0} must not start with !. List excluded patterns directly.',
    'zh-CN': 'excludeTables 中的 glob {0} 不能以 ! 开头，请直接列出需要排除的模式。',
  },
  exclude_glob: {
    en: 'Invalid excludeTables glob {0}: {1}',
    'zh-CN': 'excludeTables 中的 glob {0} 无效：{1}',
  },
  history_model: {
    en: 'Model table {0} is reserved for migration history.',
    'zh-CN': '模型表 {0} 为迁移历史保留表。',
  },
  exclude_reference: {
    en: 'Foreign key crosses the managed table boundary: {0} -> {1}. Refusing this operation.',
    'zh-CN': '外键跨越表管理范围：{0} -> {1}。拒绝此操作。',
  },
  baseline_history: {
    en: 'Baseline requires an empty migration directory and no migration history.',
    'zh-CN': '建立基线要求迁移目录与迁移历史均为空。',
  },
  baseline_drift: {
    en: 'Cannot baseline: database differs from models: {0}. Align the structures first.',
    'zh-CN': '无法建立基线：数据库与模型存在差异：{0}。请先对齐结构。',
  },
  baseline_empty: {
    en: 'Cannot baseline an empty managed schema.',
    'zh-CN': '无法为空的受管理结构建立基线。',
  },
  baseline_index: {
    en: 'Cannot reproduce unsupported indexes on baseline table {0}.',
    'zh-CN': '无法重建基线表 {0} 上不支持的索引。',
  },

  seed_config: {
    en: 'Invalid seed configuration. Expected { command: "node", args: ["./src/ts-grm/seed.ts"] }: command must be non-empty and args must be strings without null bytes.',
    'zh-CN':
      'seed 配置无效。应为 { command: "node", args: ["./src/ts-grm/seed.ts"] }：command 必须为非空字符串，args 必须为字符串数组，且不能包含空字符。',
  },
  seed_start: {
    en: 'Cannot start seed executable "{0}": {1}. Check the executable, working directory and installed dependencies.',
    'zh-CN': '无法启动 seed 可执行文件 "{0}"：{1}。请检查可执行文件、工作目录及已安装的依赖。',
  },
  lock_lost: {
    en: 'Migration lease ownership changed: {0}. The replacement lease was not removed.',
    'zh-CN': '迁移租约所有权已改变：{0}。未删除替代租约。',
  },

  lock_cleanup: {
    en: 'Migration or lock cleanup failed: {0}; {1}',
    'zh-CN': '迁移或锁清理失败：{0}；{1}',
  },

  structure_table: {
    en: 'special table semantics cannot be synchronized',
    'zh-CN': '无法同步该表的特殊语义',
  },
  structure_column: {
    en: 'generated or hidden columns, or custom collations, cannot be synchronized',
    'zh-CN': '无法同步生成列、隐藏列或自定义排序规则',
  },
  structure_constraint: {
    en: 'unsupported constraint semantics',
    'zh-CN': '无法同步该约束的特殊语义',
  },
  structure_index: {
    en: 'special index cannot be safely modified ({0})',
    'zh-CN': '无法安全修改特殊索引（{0}）',
  },
  structure_deferred_fk: {
    en: 'deferrable foreign keys are unsupported in this dialect',
    'zh-CN': '当前方言不支持同步可延迟外键',
  },
  structure_missing_key: {
    en: 'referenced primary key could not be resolved',
    'zh-CN': '无法解析外键引用的主键列',
  },

  sqlite_check_parse: {
    en: 'Cannot read an unbalanced SQLite CHECK expression.',
    'zh-CN': '无法读取括号不平衡的 SQLite CHECK 表达式。',
  },
  executor_rollback_unconfirmed: {
    en: 'Statement failed and rollback could not be confirmed: {0}; rollback error: {1}',
    'zh-CN': '语句执行失败，且无法确认事务回滚：{0}；回滚错误：{1}',
  },

  sqlite_cycle: {
    en: 'Cannot safely drop cyclic SQLite foreign keys involving {0}.',
    'zh-CN': '无法安全删除包含 {0} 的 SQLite 循环外键。',
  },
  history_order: {
    en: 'Applied migrations must form a continuous prefix; pending migration {0} precedes an applied migration.',
    'zh-CN': '已应用迁移必须构成连续前缀；待应用迁移 {0} 排在已应用迁移之前。',
  },
  unsupported_structure: {
    en: 'Unsupported database structure: {0}; {1}. Refusing to change it.',
    'zh-CN': '不支持的数据库结构：{0}；{1}。拒绝修改。',
  },
  ownership_invalid: {
    en: 'Check project ownership, referenced tables and operation scope.',
    'zh-CN': '请检查项目归属、引用表及操作范围。',
  },
  central_invalid: {
    en: 'Check the trusted history, source revision, deterministic model and isolated replay.',
    'zh-CN': '请检查可信历史基线、源提交、模型确定性及隔离重放结果。',
  },
  intent_invalid: {
    en: 'Invalid SQL intent, dependency order or changed consumed intent.',
    'zh-CN': 'SQL 意图无效、依赖顺序不正确或已消费内容被修改。',
  },
  rename_invalid: {
    en: 'Invalid or duplicate renameFrom declaration.',
    'zh-CN': 'renameFrom 声明无效或重复。',
  },
  rename_conflict: {
    en: 'Conflicting renameFrom implementation.',
    'zh-CN': '发现冲突的 renameFrom 实现。',
  },
  rolling_incompatible: {
    en: 'Untrusted or incompatible rolling upgrade. Check the pinned snapshot and old instances.',
    'zh-CN': '滚动升级不兼容或缺失可信声明，请检查快照与旧实例。',
  },
  lock_retries: { en: 'Use 0 to 20 retries per lock.', 'zh-CN': '每把锁可设置 0 到 20 次重试。' },
  lock_busy: {
    en: 'Migration lock is held: {0}. Retry after the holder exits or the stale lease expires.',
    'zh-CN': '迁移锁已被占用：{0}。请在持有者退出或残留锁过期后重试。',
  },

  model_load: { en: 'Failed to load models: {0}', 'zh-CN': '加载模型失败：{0}' },
  model_module: {
    en: 'Failed to load models: {0}\nHint: migrations load model files through Node\'s native import. Use ESM (set "type": "module") or point models to compiled ESM .js files.',
    'zh-CN':
      '加载模型失败：{0}\n提示：迁移工具通过 Node 原生 import 加载模型。请使用 ESM（在 package.json 中设置 "type": "module"），或将 models 指向编译后的 ESM .js 文件。',
  },
  model_missing: {
    en: 'Failed to load models: {0}\nHint: Check models paths, imports within the models, and installed dependencies.',
    'zh-CN': '加载模型失败：{0}\n提示：请检查 models 路径、模型内的 import 路径及已安装的依赖。',
  },
  model_naming: {
    en: 'Failed to load models: {0}\nHint: Model names must use PascalCase (for example SysUser); configure database table names separately.',
    'zh-CN':
      '加载模型失败：{0}\n提示：模型名称与数据库表名是不同的设置。若要保留表名 sys_user，可在模型的配置回调中使用 ctx.table("sys_user")。',
  },
  config_hint_module: {
    en: '\nHint: The nearest package.json determines the module type of a `.ts` configuration file. For CommonJS projects, rename the file to `.mts` or set "type": "module" in package.json.',
    'zh-CN':
      '\n提示：最近的 package.json 决定 .ts 配置文件的模块类型。CommonJS 项目可将配置文件改为 .mts，或在 package.json 中设置 "type": "module"。',
  },
  config_hint_missing: {
    en: '\nHint: An import in the configuration file cannot be resolved. Check installed packages and paths in {0}.',
    'zh-CN': '\n提示：配置文件中的 import 无法解析，请检查已安装的依赖和 {0} 中的路径。',
  },
  migrator_record_failure: {
    en: 'Migration "{0}" failed: {1}; recording the failure also failed. The incomplete state remains.',
    'zh-CN': '迁移 "{0}" 执行失败：{1}；记录失败状态也失败：{2}。未完成状态仍然保留。',
  },
  migrator_started: {
    en: 'Migration started but did not finish; inspect the database and use resolve to recover.',
    'zh-CN': '迁移已开始但尚未完成；请检查数据库，并使用 resolve 恢复状态。',
  },
  dialect_1: {
    en: 'Unknown dialect "{0}". Known dialects: {1} (implemented: {2}).',
    'zh-CN': '未知方言 "{0}"。可选方言：{1}（已实现：{2}）。',
  },
  config_1: {
    en: 'Configuration file not found. Create one of these files in the project root:\n  {0}',
    'zh-CN': '未找到配置文件。请在项目根目录创建以下任一文件：\n  {0}',
  },
  config_2: {
    en: 'Failed to load configuration file "{0}": {1}{2}',
    'zh-CN': '加载配置文件 "{0}" 失败：{1}{2}',
  },
  config_3: {
    en: 'Configuration file "{0}" must default-export a configuration object (consider defineConfig(...)).',
    'zh-CN': '配置文件 "{0}" 必须默认导出配置对象（可使用 defineConfig(...)）。',
  },
  config_4: {
    en: 'Configuration file "{0}" is missing database connection settings.',
    'zh-CN': '配置文件 "{0}" 缺少数据库连接设置。',
  },
  config_5: {
    en: 'Configuration file "{0}" is missing models (at least one model file or directory).',
    'zh-CN': '配置文件 "{0}" 缺少 models（至少指定一个模型文件或目录）。',
  },
  config_6: {
    en: 'Configuration file "{0}" has unsupported language "{1}". Use en or zh-CN.',
    'zh-CN': '配置文件 "{0}" 的语言 "{1}" 不受支持。请使用 en 或 zh-CN。',
  },
  snapshot_1: { en: 'Snapshot is not valid JSON: {0}', 'zh-CN': '快照不是有效的 JSON：{0}' },
  snapshot_2: {
    en: 'Invalid snapshot: missing formatVersion',
    'zh-CN': '快照无效：缺少 formatVersion',
  },
  snapshot_3: {
    en: 'Incompatible snapshot format: file is v{0}, engine supports v{1}',
    'zh-CN': '快照格式不兼容：文件为 v{0}，引擎支持 v{1}',
  },
  snapshot_4: {
    en: 'Invalid snapshot: schema shape mismatch',
    'zh-CN': '快照无效：schema 结构不匹配',
  },
  migrator_1: {
    en: 'Pending migrations must be applied before generating a new migration: {0}. Run tgm deploy first.',
    'zh-CN': '生成新迁移前必须先应用待执行迁移：{0}。请先运行 tgm deploy。',
  },
  migrator_2: {
    en: 'Migration "{0}" was not found in {1}; cannot resolve its state.',
    'zh-CN': '在 {1} 中未找到迁移 "{0}"，无法修正其状态。',
  },
  migrator_3: {
    en: 'Migration "{0}" has no history record and cannot be marked rolled back.',
    'zh-CN': '迁移 "{0}" 没有历史记录，无法标记为已回滚。',
  },
  migrator_4: {
    en: 'Migration "{0}" was applied but its file has changed (checksum mismatch): history {1} / disk {2}. Restore the applied file and create a new migration for corrections.',
    'zh-CN':
      '迁移 "{0}" 已应用，但文件内容被修改（checksum 不一致）：历史 {1} / 文件 {2}。请恢复已应用文件，并创建新迁移进行修正。',
  },
  migrator_5: {
    en: 'Applied migrations are missing from disk: {0}. Restore the files or correct the migration history manually.',
    'zh-CN': '已应用的迁移文件缺失：{0}。请恢复文件或手动修正迁移历史。',
  },
  migrator_6: {
    en: 'Previous migration attempts failed: {0}. The database may be partially changed. Inspect it, then use resolve --applied or resolve --rolled-back.',
    'zh-CN':
      '上一次迁移执行失败：{0}。数据库可能已发生部分变更。请检查数据库，再使用 resolve --applied 或 resolve --rolled-back。',
  },
  migrator_7: {
    en: 'SQL executor did not confirm migration completion',
    'zh-CN': 'SQL 执行器未确认迁移完成',
  },
  migrator_8: { en: 'Migration "{0}" failed: {1}', 'zh-CN': '迁移 "{0}" 执行失败：{1}' },
  runtime_1: {
    en: 'Dialect "{0}" is not implemented (ts-grm driver: {1}). Supported dialects: {2}.',
    'zh-CN': '方言 "{0}" 尚未实现（ts-grm 驱动：{1}）。支持的方言：{2}。',
  },
  runtime_2: {
    en: 'MySQL uses database.database to select a database; schema is not supported',
    'zh-CN': 'MySQL 使用 database.database 选择数据库，不支持 schema 设置',
  },
  runtime_3: {
    en: 'MySQL requires mysql2. Install it with yarn add mysql2',
    'zh-CN': 'MySQL 需要 mysql2。请运行 yarn add mysql2 安装',
  },
  runtime_4: {
    en: 'MySQL 8.0.16+ is required (current: {0}); MariaDB has not been verified',
    'zh-CN': '需要 MySQL 8.0.16 或更高版本（当前版本：{0}）；MariaDB 尚未验证',
  },
  runtime_5: {
    en: 'MySQL connection must specify a database in database.database or connectionString',
    'zh-CN': 'MySQL 连接必须在 database.database 或 connectionString 中指定数据库',
  },
  runtime_6: {
    en: 'MySQL requires lower_case_table_names=0 so model and physical table names match',
    'zh-CN': 'MySQL 要求 lower_case_table_names=0，以确保模型名称与实际表名一致',
  },
  runtime_7: { en: 'Dialect {0} is not implemented', 'zh-CN': '方言 {0} 尚未实现' },
  runtime_8: {
    en: 'Dialect "{0}" does not support schema "{1}". Remove the schema setting.',
    'zh-CN': '方言 "{0}" 不支持 schema "{1}"。请移除 schema 设置。',
  },
  runtime_9: {
    en: 'PostgreSQL requires pg. Install it with yarn add pg (or npm install pg)',
    'zh-CN': 'PostgreSQL 需要 pg。请运行 yarn add pg（或 npm install pg）安装',
  },
  runtime_10: {
    en: 'SQLite requires better-sqlite3. Install it with yarn add better-sqlite3',
    'zh-CN': 'SQLite 需要 better-sqlite3。请运行 yarn add better-sqlite3 安装',
  },
  store_1: {
    en: 'Failed to read migration directory "{0}": {1}',
    'zh-CN': '读取迁移目录 "{0}" 失败：{1}',
  },
  store_2: {
    en: 'Oracle migration history requires a schema',
    'zh-CN': 'Oracle 迁移历史需要指定 schema',
  },
  ddl_1: {
    en: 'SQLite allows at most one AUTOINCREMENT column per table ({0})',
    'zh-CN': 'SQLite 每张表最多允许一个 AUTOINCREMENT 列（{0}）',
  },
  ddl_2: {
    en: 'SQLite requires an INTEGER column for AUTOINCREMENT ({0}.{1} is {2})',
    'zh-CN': 'SQLite 的 AUTOINCREMENT 列必须为 INTEGER 类型（{0}.{1} 的类型为 {2}）',
  },
  ddl_3: {
    en: 'SQLite requires AUTOINCREMENT on the single-column primary key ({0}.{1})',
    'zh-CN': 'SQLite 的 AUTOINCREMENT 列必须是单列主键（{0}.{1}）',
  },
  ddl_mysql_1: {
    en: 'Cannot drop foreign key on {0} without its physical constraint name',
    'zh-CN': '缺少实际约束名称，无法删除表 {0} 上的外键',
  },
  ddl_mysql_2: {
    en: 'Cannot drop constraint on {0} without its physical name',
    'zh-CN': '缺少实际名称，无法删除表 {0} 上的约束',
  },
  ddl_mysql_3: {
    en: 'Altering MySQL column {0}.{1} requires the original column definition in DdlContext',
    'zh-CN': '修改 MySQL 列 {0}.{1} 需要在 DdlContext 中提供原始列定义',
  },
  ddl_mysql_4: {
    en: 'MySQL does not support DEFERRABLE or ON DELETE SET DEFAULT',
    'zh-CN': 'MySQL 不支持 DEFERRABLE 或 ON DELETE SET DEFAULT',
  },
  ddl_mysql_5: {
    en: 'MySQL does not support partial index {0}',
    'zh-CN': 'MySQL 不支持部分索引 {0}',
  },
  ddl_sqlite_1: {
    en: 'Creating table {0} requires a dialect driver in DdlGeneratorOptions.driver',
    'zh-CN': '创建表 {0} 需要在 DdlGeneratorOptions.driver 中提供方言驱动',
  },
  ddl_sqlite_2: {
    en: 'SQLite cannot add an AUTOINCREMENT column ({0}.{1}) to an existing table; AUTOINCREMENT is only allowed in CREATE TABLE as INTEGER PRIMARY KEY.',
    'zh-CN':
      'SQLite 无法向已有表添加 AUTOINCREMENT 列（{0}.{1}）；AUTOINCREMENT 只能在 CREATE TABLE 中用于 INTEGER PRIMARY KEY。',
  },
  ddl_sqlite_3: {
    en: 'SQLite cannot alter the columns or constraints of table "{0}" in place; table rebuild is not implemented. A safe rebuild must preserve external foreign keys, indexes and data. Rebuild manually, then use tgm resolve --applied <id> to record the migration.',
    'zh-CN':
      'SQLite 无法直接修改表 "{0}" 的列或约束，目前尚未实现表重建。安全重建必须保留外部外键、索引和数据。请手动重建，再使用 tgm resolve --applied <id> 记录迁移。',
  },
  ddl_postgres_1: {
    en: 'Changing the identity of existing column {0} requires a manual migration (add or drop GENERATED ... AS IDENTITY by hand, then use tgm resolve --applied <id>).',
    'zh-CN':
      '修改已有列 {0} 的自增策略需要手动迁移（手动添加或删除 GENERATED ... AS IDENTITY，再使用 tgm resolve --applied <id>）。',
  },
  vendor_ts_grm_1: {
    en: 'Invalid ts-grm schema at {0} (@ts-grm/core@{1}, @ts-grm/sql@{2}). Check the adapter in src/vendor/ts-grm.ts.',
    'zh-CN':
      'ts-grm 返回的表定义在 {0} 处无效（@ts-grm/core@{1}，@ts-grm/sql@{2}）。请检查 src/vendor/ts-grm.ts 中的适配逻辑。',
  },
  executor_sqlserver_1: {
    en: 'SQL Server statement failed and rollback could not be confirmed: {0}',
    'zh-CN': 'SQL Server 语句执行失败，无法确认事务是否已回滚：{0}',
  },
  executor_sqlserver_2: {
    en: 'SQL Server statement failed (transaction rolled back): {0}',
    'zh-CN': 'SQL Server 语句执行失败（事务已回滚）：{0}',
  },
  executor_sqlserver_3: {
    en: 'This SQL Server executor already holds a migration lock',
    'zh-CN': '此 SQL Server 执行器已持有迁移锁',
  },
  executor_sqlserver_4: {
    en: 'Could not acquire the SQL Server migration lock',
    'zh-CN': '无法获取 SQL Server 迁移锁',
  },
  executor_mysql_1: {
    en: 'MySQL statement failed: {0}. DDL commits implicitly; earlier statements may have applied. Inspect the database before using resolve.',
    'zh-CN':
      'MySQL 语句执行失败：{0}。DDL 会隐式提交，先前语句可能已经生效。使用 resolve 前请检查数据库。',
  },
  executor_mysql_2: {
    en: 'This MySQL executor already holds a migration lock',
    'zh-CN': '此 MySQL 执行器已持有迁移锁',
  },
  executor_mysql_3: {
    en: 'MySQL connection must specify a database',
    'zh-CN': 'MySQL 连接必须指定数据库',
  },
  executor_mysql_4: {
    en: 'Could not acquire the MySQL migration lock within {0}s',
    'zh-CN': '无法在 {0} 秒内获取 MySQL 迁移锁',
  },
  executor_sqlite_1: {
    en: 'Statement failed (transaction rolled back): {0}',
    'zh-CN': '语句执行失败（事务已回滚）：{0}',
  },
  executor_oracle_1: {
    en: 'Oracle statement failed: {0}. DDL commits implicitly; earlier statements may have applied. Inspect the database before using resolve.',
    'zh-CN':
      'Oracle 语句执行失败：{0}。DDL 会隐式提交，先前语句可能已经生效。使用 resolve 前请检查数据库。',
  },
  executor_oracle_2: {
    en: 'This Oracle executor already holds a migration lock',
    'zh-CN': '此 Oracle 执行器已持有迁移锁',
  },
  executor_oracle_3: {
    en: 'Oracle migration files support SQL only, not PL/SQL or SQL*Plus commands',
    'zh-CN': 'Oracle 迁移文件当前只支持 SQL，不支持 PL/SQL 或 SQL*Plus 命令',
  },
  executor_oracle_4: {
    en: 'Oracle SQL file contains an unterminated string or comment',
    'zh-CN': 'Oracle SQL 文件中的字符串或注释未闭合',
  },
  executor_postgres_1: {
    en: 'Statement failed (transaction rolled back): {0}',
    'zh-CN': '语句执行失败（事务已回滚）：{0}',
  },
  executor_postgres_2: {
    en: 'Could not acquire migration lock within 10s: {0}',
    'zh-CN': '无法在 10 秒内获取迁移锁：{0}',
  },
  introspector_sqlserver_1: {
    en: 'Table {0} is temporal or memory-optimized, which is not supported',
    'zh-CN': '表 {0} 使用时态表或内存优化结构，目前不受支持',
  },
  introspector_sqlserver_2: {
    en: 'Constraint {0} uses a custom clustered layout, which is not supported',
    'zh-CN': '约束 {0} 使用自定义聚集布局，目前不受支持',
  },
  introspector_sqlserver_3: {
    en: 'Foreign key {0} crosses schemas, has an ON UPDATE action, or is disabled/untrusted; migration is not supported',
    'zh-CN': '外键 {0} 跨 schema、包含 ON UPDATE 动作，或处于禁用/不可信状态，无法迁移',
  },
  introspector_sqlserver_4: {
    en: 'CHECK {0} is disabled or untrusted',
    'zh-CN': 'CHECK {0} 已禁用或处于不可信状态',
  },
  introspector_sqlserver_5: {
    en: 'Index {0} uses unsupported clustering, descending order, INCLUDE or disabled attributes',
    'zh-CN': '索引 {0} 使用不受支持的聚集、降序、INCLUDE 或禁用属性',
  },
  introspector_sqlserver_6: {
    en: 'Failed to introspect SQL Server schema: {0}',
    'zh-CN': '读取 SQL Server 数据库结构失败：{0}',
  },
  introspector_sqlserver_7: {
    en: 'Column {0} uses an unsupported generated, sparse, hidden or user-defined type',
    'zh-CN': '列 {0} 使用不受支持的生成列、稀疏列、隐藏列或自定义类型',
  },
  introspector_sqlserver_8: {
    en: 'Column {0} uses rowversion, which is not supported',
    'zh-CN': '列 {0} 使用 rowversion，目前不受支持',
  },
  introspector_mysql_1: {
    en: 'Table {0} uses {1}; only InnoDB is supported',
    'zh-CN': '表 {0} 使用 {1}，目前仅支持 InnoDB',
  },
  introspector_mysql_2: {
    en: 'Failed to introspect MySQL schema: {0}',
    'zh-CN': '读取 MySQL 数据库结构失败：{0}',
  },
  introspector_mysql_3: {
    en: 'Generated or hidden column {0}.{1} is not supported',
    'zh-CN': '不支持生成列或隐藏列 {0}.{1}',
  },
  introspector_mysql_4: {
    en: 'CHECK {0} is not enforced and cannot be migrated',
    'zh-CN': 'CHECK {0} 未强制执行，无法迁移',
  },
  introspector_mysql_5: {
    en: 'Foreign key {0} references another database, which is not supported',
    'zh-CN': '外键 {0} 引用其他数据库，目前不受支持',
  },
  introspector_mysql_6: {
    en: 'Foreign key {0} uses unsupported ON UPDATE {1}',
    'zh-CN': '外键 {0} 使用不受支持的 ON UPDATE {1}',
  },
  introspector_mysql_7: {
    en: 'Unsupported MySQL constraint {0}',
    'zh-CN': '不支持 MySQL 约束 {0}',
  },
  introspector_mysql_8: {
    en: 'Index {0} uses a prefix, expression, descending, hidden or non-BTREE definition; migration is not supported',
    'zh-CN': '索引 {0} 使用前缀、表达式、降序、隐藏或非 BTREE 定义，无法迁移',
  },
  introspector_mysql_9: { en: 'Unsupported ON DELETE {0}', 'zh-CN': '不支持 ON DELETE {0}' },
  introspector_sqlite_1: {
    en: 'Failed to introspect SQLite schema: {0}',
    'zh-CN': '读取 SQLite 数据库结构失败：{0}',
  },
  introspector_oracle_1: {
    en: 'Oracle table {0} uses a temporary, nested or index-organized structure, which is not supported',
    'zh-CN': 'Oracle 表 {0} 使用临时表、嵌套表或索引组织表结构，目前不受支持',
  },
  introspector_oracle_2: {
    en: 'Constraint {0} is disabled, unvalidated or deferred, which is not supported',
    'zh-CN': '约束 {0} 已禁用、未经验证或处于延迟状态，目前不受支持',
  },
  introspector_oracle_3: {
    en: 'Foreign key {0} references another schema, which is not supported',
    'zh-CN': '外键 {0} 引用其他 schema，目前不受支持',
  },
  introspector_oracle_4: {
    en: 'CHECK {0} exceeds the catalog expression length and cannot be read safely',
    'zh-CN': 'CHECK {0} 超出数据库目录的表达式长度限制，无法安全读取',
  },
  introspector_oracle_5: {
    en: 'Unsupported Oracle constraint type {0}',
    'zh-CN': '不支持 Oracle 约束类型 {0}',
  },
  introspector_oracle_6: {
    en: 'Index {0} uses an expression, descending order or a special structure, which is not supported',
    'zh-CN': '索引 {0} 使用表达式、降序或特殊结构，目前不受支持',
  },
  introspector_oracle_7: {
    en: 'Failed to introspect Oracle schema: {0}',
    'zh-CN': '读取 Oracle 数据库结构失败：{0}',
  },
  introspector_oracle_8: {
    en: 'Virtual or hidden column {0} is not supported',
    'zh-CN': '不支持虚拟列或隐藏列 {0}',
  },
  introspector_postgres_1: {
    en: 'Failed to introspect PostgreSQL schema "{0}": {1}',
    'zh-CN': '读取 PostgreSQL schema "{0}" 失败：{1}',
  },
  server_connections_1: {
    en: 'SQL Server requires mssql. Install it with yarn add mssql',
    'zh-CN': 'SQL Server 需要 mssql。请运行 yarn add mssql 安装',
  },
  server_connections_2: {
    en: 'SQL Server 2016+ is required',
    'zh-CN': '需要 SQL Server 2016 或更高版本',
  },
  server_connections_3: {
    en: 'Oracle requires oracledb. Install it with yarn add oracledb',
    'zh-CN': 'Oracle 需要 oracledb。请运行 yarn add oracledb 安装',
  },
  server_connections_4: { en: 'Oracle 19c+ is required', 'zh-CN': '需要 Oracle 19c 或更高版本' },
  server_connections_5: {
    en: 'Could not determine the Oracle schema',
    'zh-CN': '无法确定 Oracle 的 schema',
  },
  server_ddl_1: {
    en: 'Cannot drop constraint on {0} without its physical name',
    'zh-CN': '缺少实际名称，无法删除表 {0} 上的约束',
  },
  server_ddl_2: {
    en: 'Altering {0} column {1}.{2} requires its original definition in DdlContext',
    'zh-CN': '修改 {0} 列 {1}.{2} 需要在 DdlContext 中提供原始定义',
  },
  server_ddl_3: {
    en: 'Changing the identity strategy requires a manual migration',
    'zh-CN': '修改自增策略需要手动迁移',
  },
  server_ddl_4: {
    en: 'Deferrable foreign keys are not supported by this migration dialect',
    'zh-CN': '此迁移方言不支持可延迟的外键',
  },
  server_ddl_5: {
    en: 'Oracle does not support ON DELETE SET DEFAULT',
    'zh-CN': 'Oracle 不支持 ON DELETE SET DEFAULT',
  },
  server_ddl_6: { en: 'Oracle does not support partial indexes', 'zh-CN': 'Oracle 不支持部分索引' },
  server_ddl_7: {
    en: 'Unsupported SQL Server collation name',
    'zh-CN': '不支持此 SQL Server 排序规则名称',
  },
  schema_adapter_1: {
    en: 'Invalid patch metadata for column {0}.{1}: {2}',
    'zh-CN': '列 {0}.{1} 的补丁元数据无效：{2}',
  },
  schema_adapter_2: {
    en: 'Column {0}.{1} declares both autoIncrement() and default(...); a database-generated column cannot carry an explicit default. Remove one of them.',
    'zh-CN':
      '列 {0}.{1} 同时声明了 autoIncrement() 和 default(...)；由数据库生成值的列不能带有显式默认值。请移除其中一项。',
  },
  schema_adapter_3: { en: 'Unsupported constraint type: {0}', 'zh-CN': '不支持此约束类型：{0}' },
  schema_patches_1: {
    en: 'Failed to read column patch metadata {0}: {1}',
    'zh-CN': '读取列补丁元数据 {0} 失败：{1}',
  },
  schema_patches_2: {
    en: 'Invalid column patch metadata {0}: expected boolean',
    'zh-CN': '列补丁元数据 {0} 无效：需要布尔值',
  },
  schema_patches_3: {
    en: 'Unsupported default value for column {0}.{1}: expected a literal (string / number / boolean / bigint) or an upstream dsl.native.* expression. Other ts-grm expressions are not valid column defaults.',
    'zh-CN':
      '列 {0}.{1} 的默认值不受支持：需要字面量（字符串、数值、布尔值或大整数）或上游 dsl.native.* 表达式。其他 ts-grm 表达式不能用作列默认值。',
  },
  schema_patches_4: {
    en: 'Unsupported dsl.native interpolation for column {0}.{1}: only literals, nested dsl.native expressions and interpolated values can be rendered as a column default.',
    'zh-CN':
      '列 {0}.{1} 的 dsl.native 插值不受支持：只有字面量、嵌套的 dsl.native 表达式和插值值可以渲染为列默认值。',
  },
  schema_patches_5: {
    en: 'Unsupported array interpolation for column {0}.{1}: arrays cannot be rendered as a column default.',
    'zh-CN': '列 {0}.{1} 的数组插值不受支持：数组不能渲染为列默认值。',
  },
  schema_patches_6: {
    en: 'Unsupported interpolated value for column {0}.{1}: only literals, Date and expressions can be rendered as a column default.',
    'zh-CN': '列 {0}.{1} 的插值值不受支持：只有字面量、Date 和表达式可以渲染为列默认值。',
  },
} as const;

export type DiagnosticKey = keyof typeof diagnostics;
