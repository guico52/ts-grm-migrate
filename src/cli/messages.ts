import { CONFIG_FILENAMES, type OutputLanguage } from '../config.js';

const en = {
  usage: `ts-grm-migrate — Database migrations for ts-grm

Usage: tgm <command> [options]

Commands:
  guide --interactive | --flow adopt|prepare|recover   Preview guarded steps
  guide --flow recover --outcome applied|rolled-back|unknown   Select verified result
  completion --shell bash|zsh|fish   Print completion script
  central-history              List source, app version and artifact
  generate --intents FILE      Order explicit SQL changes around generated DDL
  sandbox --target METHOD [--fixture FILE --assert FILE]
  reconcile                    Compare local, applied and official states
  central --baseline HASH --source SHA --target METHOD [--intents FILE] [--app-version V --artifact SHA256]
  central-check --baseline HASH   Verify central history and model
  rehearse --through ID --fixture FILE --assert FILE --target METHOD   Test an upgrade with sample data
  preflight                    Check existing data and review pending SQL
  fleet --tenants A,B [--concurrency N]   Compare, or deploy with --require-plan
  heads | join [-n name]       List dependency heads or create a merge migration
  catalog --schemas A,B        Inspect native objects
  reverse [--target METHOD --write]   Assess and verify rollback for the latest migration
  review                       Check SQL and snapshot against models offline
  ci [--target METHOD]         Review then replay [--accept-risk SHA256]
  doctor                       Check project and database readiness without writes
  pull [--tables A,B] [--merge --strategy ast --split]          Preview models [--out path --write]
  rollback [--steps N | --to ID] [--recovery]  Review --preview then execute --digest SHA256
  data [--keys] [--delay-ms N] --id ID --script file.mts --lockfile path [--batches N] [--inputs DIR] [--preview | --digest SHA256]  Resume data migration
  conflicts --other DIR        Inspect branch overlap. rebase --other DIR --unpublished --target METHOD
  audit --file LOG [--digest SHA]     Verify and export execution records
  attest --dir DIR --public-key PEM   Verify a signed artifact
  bundle --plan FILE --out DIR [--offline --sign-key PEM]  Package verified SQL and runtime
  transition --other DIR [--preview]  Finish a verified legacy prefix
  squash [--mode schema --target METHOD] [--through ID]  Compact SQL history (--preview or --out DIR)
  init --dialect NAME          Scaffold config, model and CI checks
  graph --out FILE.html [--other DIR] [--left ID --right ID]   Offline history graph. lint --sarif FILE.sarif
  create -n <name> [--rollback] [--progress-table] Create SQL and optional manual recovery file
  plan [--offline] [--online]             Preview model SQL and data risks
  plan --pending               Review actual pending SQL
  lint                         Review all migration files offline
  generate [-n <name>]         Generate offline SQL and snapshot (--preview or --draft)
  finalize --id <id> --target <method>   Replay and seal an edited draft
  verify --target <method>     Replay using memory, docker or podman [--init-snapshot]
  diff                         Compare database with applied snapshot
  history [--markdown]         List migrations and changes
  dev [-n <name>]              Generate and apply a migration
  seed [-- <args...>]          Run the configured seed script
  baseline [-n <name>]         Adopt existing tables without executing business DDL
  deploy                       Apply pending migrations
  --require-plan <file>        Require verified plan (deploy) [--accept-risk <digest>]
  --out <file.json>            Save review plan (plan --pending)
  --plan <file.json>           Verify plan and write <file.json>.verified.json (verify)
  push                         Sync the database without migration history
  status                       Show migration status
  validate                     Check history integrity, allowing pending files
  check                        Check model/database differences (exit 1 on drift)
  resolve --applied <id>       Mark a migration as applied
  resolve --rolled-back <id>   Mark a migration as rolled back

Options:
  -n, --name <name>            Migration name (dev / baseline / generate / create)
  --config <path>              Configuration file path
  --create-only                Generate SQL without applying it (dev)
  --dry-run                    Preview SQL without changes (push)
  --json                       JSON summary (without --detail, --interactive or --markdown)
  --strict                     Fail on pending files (status) or drift (deploy)
  --force                      Skip destructive-change confirmation
  --detail                     Show steps, SQL and lock information
  --lang <en|zh-CN>            Output language (overrides config)
  -h, --help                   Show help

Configuration files:
  ${CONFIG_FILENAMES.join('\n  ')}
`,
  baselineCreated: (id: string) => `Baseline ${id} recorded; business tables were not modified.`,
  seedMissing:
    'No seed configured. Add seed: { command: "node", args: ["./src/ts-grm/seed.ts"] } to your configuration.',
  seedOption: (flag: string) =>
    `Unsupported seed option --${flag}. Pass script arguments after --.`,
  seedStarted: 'Running seed script...',
  seedCompleted: 'Seed completed.',
  seedFailed: (code: number) => `Seed failed (exit code ${code}).`,
  dataCondition: (table: string) =>
    `Existing data in ${table} must satisfy the new NOT NULL, key or CHECK constraints. SQL may fail; non-transactional DDL may partially apply.`,
  strictOnly: '--strict is only supported by status and deploy.',
  validHistory: (count: number) => `Migration history is valid. Pending: ${count}.`,
  strictDrift: (ids: string) =>
    ids
      ? `Schema drift detected. Already committed: ${ids}.`
      : 'Schema drift detected. No new migrations committed.',
  dryRunPush: 'Option --dry-run is only supported by push.',
  invalidLanguage: (value: string) => `Unsupported language "${value}". Use en or zh-CN.`,
  badArguments: 'Invalid, missing or repeated arguments. See tgm --help.',
  invalidOption: (flag: string) => `Option --${flag} does not take a value.`,
  unknownCommand: (command: string) => `Unknown command "${command}".`,
  config: (file: string) => `Config: ${file}`,
  target: (target: string) => `Target: ${target}`,
  cancelled: 'Cancelled.',
  error: 'Error',
  connectionStringLabel: '(connection string)',
  defaultDatabaseLabel: '(default database)',
  devApplied: (id: string, target: string) => `Generated and applied migration ${id} to ${target}.`,
  createOnlyDev: '--create-only is only supported by dev.',
  devCreated: (id: string) => `Generated migration ${id}; review the SQL, then run tgm deploy.`,
  checkPassed: (target: string) => `${target} matches the model.`,
  devNoop: (target: string) => `${target} is up to date; no migration needed.`,
  deploymentSummary: (ms: number, ids: string) =>
    `Deployment took ${ms}ms. Committed migrations: ${ids}`,
  deploymentFailure: (id: string) =>
    `Failed: ${id}. Inspect tgm status and the database before tgm resolve.`,
  deployApplied: (count: number, target: string) =>
    `Applied ${count} migration${count === 1 ? '' : 's'} to ${target}.`,
  deployNoop: (target: string) => `No pending migrations for ${target}.`,
  pushApplied: (count: number, target: string) =>
    `Synced ${target} (${count} statement${count === 1 ? '' : 's'}).`,
  pushNoop: (target: string) => `${target} is up to date; no sync needed.`,
  drift: (target: string) => `Warning: ${target} differs from the model:`,
  driftTable: (table: string, summary: string) => `  - Table ${table}: ${summary}`,
  driftHint: 'Check for a partial migration or manual database changes.',
  knownDrift: (count: number) =>
    `Ignored ${count} difference${count === 1 ? '' : 's'} that cannot be compared reliably.`,
  noMigrations: 'No migrations found.',
  appliedHeading: 'Applied:',
  pendingHeading: 'Pending:',
  failed: 'failed',
  noPending: 'No pending migrations.',
  resolvedApplied: (id: string) => `Marked ${id} as applied.`,
  resolvedRolledBack: (id: string) => `Marked ${id} as rolled back.`,
  resolveConflict: 'Choose only one of --applied and --rolled-back.',
  resolveRequired: 'resolve requires --applied <id> or --rolled-back <id>.',
  nonInteractive:
    'Cannot confirm in a non-interactive session. Retry with --force after reviewing the change.',
  confirm: 'Continue? (y/N) ',
  destructive: 'Potentially destructive changes:',
  dropTable: (table: string) => `  - Drop table ${table}`,
  dropColumn: (table: string, column: string) => `  - Drop column ${table}.${column}`,
  dropIndex: (table: string, index: string) =>
    `  - Drop unique index ${table}.${index} (removes uniqueness enforcement)`,
  alterColumn: (table: string, column: string, type: string) =>
    `  - Alter column type ${table}.${column} → ${type}`,
  detailProcessLock: (path: string) => `Acquired process lock: ${path}`,
  detailDatabaseLock: (key: string) => `Acquired database lock: ${key}`,
  detailSql: (sql: string) => `Executing SQL:\n${sql}`,
  detailMigration: (id: string) => `Applying migration: ${id}`,
  detailApplied: (id: string) => `Applied migration: ${id}`,
  detailSkipped: (count: number) => `Skipped ${count} already applied migrations.`,
};

export type CliMessages = typeof en;

const zhCN = {
  baselineCreated: (id: string) => `基线 ${id} 已记录；业务表未修改。`,
  seedMissing:
    '未配置 seed。请在配置中添加 seed: { command: "node", args: ["./src/ts-grm/seed.ts"] }。',
  seedOption: (flag: string) => `seed 不支持选项 --${flag}。脚本参数请放在 -- 之后。`,
  seedStarted: '正在运行 seed 脚本……',
  seedCompleted: 'Seed 执行完成。',
  seedFailed: (code: number) => `Seed 执行失败（退出码 ${code}）。`,
  dataCondition: (table: string) =>
    `${table} 的已有数据必须满足新的非空、键或 CHECK 约束。SQL 可能失败；非事务型 DDL 可能部分生效。`,
  strictOnly: '--strict 仅支持 status 和 deploy。',
  validHistory: (count: number) => `迁移历史校验通过，待应用 ${count} 个迁移。`,
  strictDrift: (ids: string) =>
    ids ? `检测到结构差异，已提交的迁移：${ids}。` : '检测到结构差异，本次未提交新迁移。',
  dryRunPush: '--dry-run 仅支持 push。',
  usage: `ts-grm-migrate — ts-grm 的数据库迁移工具

用法: tgm <命令> [选项]

命令:
  guide --interactive | --flow adopt|prepare|recover   预览接管、部署准备或恢复步骤
  guide --flow recover --outcome applied|rolled-back|unknown   按核实结果选择步骤
  completion --shell bash|zsh|fish   输出补全脚本
  central-history              列出源提交、业务版本与制品
  generate --intents FILE      在生成的 DDL 前后按依赖编排显式 SQL
  sandbox --target METHOD [--fixture FILE --assert FILE]
  reconcile                    只读核对本地变更、已执行历史和正式快照
  central --baseline HASH --source SHA --target METHOD [--intents FILE] [--app-version V --artifact SHA256]
  central-check --baseline HASH   核对中心历史与模型
  rehearse --through ID --fixture FILE --assert FILE --target METHOD   用样本数据演练升级
  preflight                    只读检查存量数据与目标模型的兼容性，审查待执行 SQL
  fleet --tenants A,B [--concurrency N]   环境对账，加 --require-plan 灰度部署
  heads | join [-n name]       列出分支顶点或生成合并迁移
  catalog --schemas A,B        读取各命名空间的原生对象
  reverse [--target METHOD --write]   分析并验证末尾迁移的反向 SQL
  review                       离线审查 SQL、快照和模型
  ci [--target METHOD]         审查并隔离重放 [--accept-risk SHA256]
  doctor                       只读检查项目、数据库和隔离重放环境
  pull [--tables A,B] [--merge --strategy ast --split]          预览反向模型 [--out path --write]
  rollback [--steps N | --to ID] [--recovery]  先 --preview 再以 --digest SHA256 执行
  data [--keys] [--delay-ms N] --id ID --script file.mts --lockfile path [--batches N] [--inputs DIR] [--preview | --digest SHA256]  继续数据迁移
  conflicts --other DIR        分支冲突检查。rebase --other DIR --unpublished --target METHOD
  audit --file LOG [--digest SHA]     校验并导出执行记录
  attest --dir DIR --public-key PEM   在可信主机验证签名和文件清单
  bundle --plan FILE --out DIR [--offline --sign-key PEM]  打包已验证 SQL 和运行时
  transition --other DIR [--preview]  完成已校验的旧迁移前缀
  squash [--mode schema --target METHOD] [--through ID]  压缩历史（--preview 或 --out DIR）
  init --dialect NAME          生成配置、模型和 CI 示例
  graph --out FILE.html [--other DIR] [--left ID --right ID]   离线历史图。lint --sarif FILE.sarif
  create -n <name> [--rollback] [--progress-table] 创建 SQL 和可选的手工回退文件
  plan [--offline] [--online]             预览模型 SQL 与数据风险
  plan --pending               审查实际待执行 SQL
  lint                         离线检查所有迁移文件
  generate [-n <name>]         离线生成 SQL 和快照（--preview 预览或 --draft 草稿）
  finalize --id <id> --target <method>   重放草稿并定稿
  verify --target <method>     隔离重放 memory、docker 或 podman [--init-snapshot]
  diff                         比较数据库与已应用快照
  history [--markdown]         查看历史与差异
  dev [-n <name>]              生成并应用迁移
  seed [-- <参数...>]          运行配置的 seed 脚本
  baseline [-n <name>]         接管既有表，仅记录基线
  deploy                       应用待处理迁移
  --require-plan <file>        部署要求已验证清单 [--accept-risk <摘要>]
  --out <file.json>            保存审查清单（plan --pending）
  --plan <file.json>           验证并生成 <file.json>.verified.json（verify）
  push                         同步数据库，不记录迁移历史
  status                       查看迁移状态
  validate                     只读校验迁移历史，允许待应用文件
  check                        检查模型与数据库差异（有差异时退出码为 1）
  resolve --applied <id>       标记迁移已应用
  resolve --rolled-back <id>   标记迁移已回滚

选项:
  -n, --name <name>            迁移名（dev / baseline / generate / create）
  --config <path>              配置文件路径
  --create-only                仅生成 SQL，不应用迁移（dev）
  --dry-run                    预览 SQL，不修改数据库（push）
  --json                       结构化摘要（不能与 --detail、--interactive、--markdown 同用）
  --strict                     待应用文件（status）或结构差异（deploy）导致失败
  --force                      跳过破坏性变更确认
  --detail                     显示执行步骤、SQL 和锁信息
  --lang <en|zh-CN>            输出语言（覆盖配置）
  -h, --help                   显示帮助

配置文件:
  ${CONFIG_FILENAMES.join('\n  ')}
`,
  invalidLanguage: (value: string) => `不支持语言 "${value}"。请使用 en 或 zh-CN。`,
  badArguments: '参数无效、缺失或重复，请查看 tgm --help。',
  invalidOption: (flag: string) => `选项 --${flag} 不需要参数。`,
  unknownCommand: (command: string) => `未知命令 "${command}"。`,
  config: (file: string) => `配置：${file}`,
  target: (target: string) => `目标：${target}`,
  cancelled: '已取消。',
  error: '错误',
  connectionStringLabel: '（连接字符串）',
  defaultDatabaseLabel: '（默认数据库）',
  devApplied: (id: string, target: string) => `已在 ${target} 生成并应用迁移 ${id}。`,
  createOnlyDev: '--create-only 仅用于 dev。',
  devCreated: (id: string) => `已生成迁移 ${id}；审核 SQL 后运行 tgm deploy。`,
  checkPassed: (target: string) => `${target} 与模型一致。`,
  devNoop: (target: string) => `${target} 已是最新，无需迁移。`,
  deploymentSummary: (ms: number, ids: string) => `部署耗时 ${ms}ms，已提交迁移：${ids}`,
  deploymentFailure: (id: string) =>
    `迁移 ${id} 失败。运行 tgm resolve 前，请先核对 tgm status 和数据库现状。`,
  deployApplied: (count: number, target: string) => `已在 ${target} 应用 ${count} 个迁移。`,
  deployNoop: (target: string) => `${target} 没有待应用的迁移。`,
  pushApplied: (count: number, target: string) => `已同步 ${target}（${count} 条语句）。`,
  pushNoop: (target: string) => `${target} 已是最新，无需同步。`,
  drift: (target: string) => `警告：${target} 与模型不一致：`,
  driftTable: (table: string, summary: string) => `  - 表 ${table}：${summary}`,
  driftHint: '请检查迁移是否完整执行，或数据库是否被手工修改。',
  knownDrift: (count: number) => `另有 ${count} 处差异因已知限制无法比对，已忽略。`,
  noMigrations: '没有任何迁移。',
  appliedHeading: '已应用：',
  pendingHeading: '待应用：',
  failed: '失败',
  noPending: '没有待应用的迁移。',
  resolvedApplied: (id: string) => `已标记为已应用：${id}`,
  resolvedRolledBack: (id: string) => `已标记回滚：${id}`,
  resolveConflict: '--applied 与 --rolled-back 只能选一个。',
  resolveRequired: 'resolve 需要 --applied <id> 或 --rolled-back <id>。',
  nonInteractive: '当前不是交互环境；确认后请加 --force 重试。',
  confirm: '是否继续？(y/N) ',
  destructive: '检测到可能丢失数据的变更：',
  dropTable: (table: string) => `  - 删除表 ${table}`,
  dropColumn: (table: string, column: string) => `  - 删除列 ${table}.${column}`,
  dropIndex: (table: string, index: string) =>
    `  - 删除唯一索引 ${table}.${index}（取消唯一性约束）`,
  alterColumn: (table: string, column: string, type: string) =>
    `  - 修改列类型 ${table}.${column} → ${type}`,
  detailProcessLock: (path: string) => `已获取进程锁：${path}`,
  detailDatabaseLock: (key: string) => `已获取数据库锁：${key}`,
  detailSql: (sql: string) => `执行 SQL:\n${sql}`,
  detailMigration: (id: string) => `正在应用迁移：${id}`,
  detailApplied: (id: string) => `已应用迁移：${id}`,
  detailSkipped: (count: number) => `跳过 ${count} 个已应用迁移。`,
} satisfies CliMessages;

const CATALOG = { en, 'zh-CN': zhCN } satisfies Record<OutputLanguage, CliMessages>;

export type CliLanguage = OutputLanguage;

export function messages(language: CliLanguage): CliMessages {
  return CATALOG[language];
}
