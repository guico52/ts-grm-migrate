import path from 'node:path';
/**
 * CLI 入口 —— 装好依赖后，在项目根敲命令即可。
 *
 *   ts-grm-migrate dev --name init    对比模型与数据库，生成并应用一个迁移
 *   ts-grm-migrate deploy             应用所有未应用的迁移（部署 / CI）
 *   ts-grm-migrate push [--force]     直接同步成模型的样子（不记历史）
 *   ts-grm-migrate status             查看迁移状态
 *
 * 配置文件在项目根自动查找（见 `src/config.ts` 的候选名）。
 */
import { createInterface } from 'node:readline/promises';
import { type Report, runJson } from './cli/json.js';
import { type CliLanguage, type CliMessages, messages } from './cli/messages.js';
import type { ParsedArgs, RunOptions } from './cli/types.js';
import type { MigrateConfig } from './config.js';
import { loadConfig } from './config.js';
import { dataInputs, loadDataJob } from './data.js';
import { diagnostic } from './diagnostics/error.js';
import type { DestructiveChange, Diff } from './diff/types.js';
import type { SchemaDrift } from './drift.js';
import { abnormalDrift } from './drift.js';
import { manifestPath } from './manifest.js';
import { MigrationAbortedError, type MigrationProgress } from './migrator.js';
import type { Runtime } from './runtime.js';
import { createRuntime } from './runtime.js';
import { runSeed } from './seed.js';
import { deploymentGuard, workflow, workflowCommands } from './workflow.js';
import { authorizeWrite } from './write-policy.js';

export type { ParsedArgs, RunOptions } from './cli/types.js';

import { audit, telemetry } from './telemetry.js';

const commands = [
  'guide',
  'completion',
  'audit',
  'fleet',
  'attest',
  'catalog',
  'doctor',
  'init',
  'data',
  'rollback',
  'dev',
  'deploy',
  'push',
  'status',
  'validate',
  'resolve',
  'check',
  'seed',
  'baseline',
  ...workflowCommands,
];
const BOOLEAN_FLAGS = new Set([
  'split',
  'keys',
  'progress-table',
  'init-snapshot',
  'preview',
  'recovery',
  'markdown',
  'write',
  'merge',
  'online',
  'offline',
  'pending',
  'unpublished',
  'draft',
  'rollback',
  'interactive',
  'help',
  'h',
  'json',
  'force',
  'detail',
  'create-only',
  'strict',
  'dry-run',
]);

/** 解析 argv：`--k v` / `--k=v` / `-h` / 位置参数（第一个位置参数是命令） */
/**
 * 短选项 → 长选项别名。
 * 只有登记过的短选项才会吃掉下一个参数，其余一律按布尔开关处理
 * （否则 `-h dev` 会把命令名当成 help 的值）。
 */
const SHORT_FLAG_ALIASES: Record<string, string> = { n: 'name' };

export function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  const flags = new Map<string, string | true>();
  let invalidArguments = false;
  const set = (key: string, value: string | true) => {
    if (flags.has(key)) invalidArguments = true;
    flags.set(key, value);
  };
  let command: string | undefined;
  let passthrough: ReadonlyArray<string> = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        set(arg.slice(2, eq), arg.slice(eq + 1));
        continue;
      }
      const name = arg.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(name) && next != null && !next.startsWith('-')) {
        set(name, next);
        i++;
      } else {
        set(name, true);
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      const eq = short.indexOf('=');
      if (eq >= 0) {
        const key = short.slice(0, eq);
        set(SHORT_FLAG_ALIASES[key] ?? key, short.slice(eq + 1));
        continue;
      }
      const canonical = SHORT_FLAG_ALIASES[short];
      const next = argv[i + 1];
      if (canonical != null && next != null && !next.startsWith('-')) {
        set(canonical, next);
        i++;
      } else {
        set(canonical ?? short, true);
      }
    } else if (command == null) {
      command = arg;
    } else invalidArguments = true;
  }
  return { command, flags, passthrough, ...(invalidArguments ? { invalidArguments } : {}) };
}

/**
 * 执行一条命令，返回退出码。
 *
 * 不调用 `process.exit`，也不直接写 console（可注入），便于测试。
 */
export async function run(
  argv: ReadonlyArray<string>,
  cwd: string,
  options: RunOptions = {},
): Promise<number> {
  options.signal?.throwIfAborted();
  const args = parseArgs(argv);
  const progress: {
    applied: string[];
    current?: string;
    metrics?: import('./telemetry.js').Metrics;
  } = { applied: [] };
  if (args.flags.has('json') && !args.flags.has('help') && !args.flags.has('h')) {
    const silent = () => {};
    return runJson(
      args,
      commands,
      (report) =>
        execute(args, cwd, { ...options, log: silent, errorLog: silent }, report, progress),
      options.log ?? console.log,
      progress,
    );
  }
  const start = Date.now();
  let language: CliLanguage = args.flags.get('lang') === 'zh-CN' ? 'zh-CN' : 'en';
  const summary = () =>
    messages(language).deploymentSummary(Date.now() - start, progress.applied.join(', ') || '-');
  try {
    const code = await execute(
      args,
      cwd,
      {
        ...options,
        onLanguage(selected) {
          language = selected;
          options.onLanguage?.(selected);
        },
      },
      undefined,
      progress,
    );
    if (
      args.command === 'deploy' &&
      !args.flags.has('help') &&
      !args.flags.has('h') &&
      (progress.applied.length || code === 0)
    )
      (options.log ?? console.log)(summary());
    return code;
  } catch (error) {
    if (args.command === 'deploy') {
      const log = options.errorLog ?? console.error;
      log(summary());
      if (progress.current) log(messages(language).deploymentFailure(progress.current));
    }
    throw error;
  }
}

async function execute(
  args: ParsedArgs,
  cwd: string,
  options: RunOptions,
  report: Report | undefined,
  progress: { applied: string[]; current?: string; metrics?: import('./telemetry.js').Metrics },
): Promise<number> {
  const log = options.log ?? ((message: string) => console.log(message));
  const errorLog = options.errorLog ?? ((message: string) => console.error(message));
  const { command, flags, passthrough } = args;
  const lang = flags.get('lang');
  const initialLanguage: CliLanguage = lang === 'zh-CN' ? 'zh-CN' : 'en';
  let m = messages(initialLanguage);

  if (lang != null && lang !== 'en' && lang !== 'zh-CN') {
    errorLog(m.invalidLanguage(String(lang)));
    return 1;
  }

  if (command == null || command === 'help' || flags.has('help') || flags.has('h')) {
    log(m.usage);
    return 0;
  }
  if (!commands.includes(command)) {
    errorLog(m.unknownCommand(command));
    log(m.usage);
    return 1;
  }

  const detail = flags.has('detail');
  const configFlag = flags.get('config');
  if (
    args.invalidArguments ||
    (command !== 'seed' && passthrough.length) ||
    (configFlag !== undefined && (configFlag === true || !configFlag.trim()))
  ) {
    errorLog(m.badArguments);
    return 1;
  }
  if (command === 'completion' || command === 'guide') {
    if (
      [...flags.keys()].some(
        (k) =>
          ![
            'lang',
            'json',
            'config',
            ...(command === 'completion' ? ['shell'] : ['flow', 'outcome', 'interactive']),
          ].includes(k),
      )
    )
      return 1;
    if (command === 'completion') {
      const shell = flags.get('shell');
      const list = commands.join(' ');
      const script =
        shell === 'bash'
          ? `complete -W '${list}' tgm`
          : shell === 'zsh'
            ? `compdef '_arguments "1:command:(${list})"' tgm`
            : shell === 'fish'
              ? `complete -c tgm -f -n __fish_use_subcommand -a '${list}'`
              : null;
      if (!script) {
        errorLog(m.badArguments);
        return 1;
      }
      report?.({ summary: { script, commands } });
      log(script);
      return 0;
    }
    let flow = flags.get('flow');
    let outcome = flags.get('outcome');
    const zh = initialLanguage === 'zh-CN';
    if (flags.has('interactive')) {
      if (
        !process.stdin.isTTY ||
        outcome !== undefined ||
        flow !== undefined ||
        flags.get('interactive') !== true
      )
        return 1;
      const reader = createInterface({ input: process.stdin, output: process.stderr });
      try {
        flow = (
          await reader.question(
            zh ? '选择流程 (adopt/prepare/recover) ' : 'Choose flow (adopt/prepare/recover) ',
          )
        ).trim();
        if (flow === 'recover')
          outcome =
            (
              await reader.question(
                zh
                  ? '已核实的数据库状态 (applied/rolled-back/unknown) '
                  : 'Verified database outcome (applied/rolled-back/unknown) ',
              )
            ).trim() || 'unknown';
        if (
          flow === 'adopt' &&
          (
            await reader.question(
              zh
                ? '已验证备份并核对模型和库结构一致？ (yes/no) '
                : 'Verified backup and matching model and database? (yes/no) ',
            )
          ).trim() !== 'yes'
        ) {
          log(
            zh
              ? '请先完成备份、还原演练和结构核对。'
              : 'First verify a backup, rehearse restoration and compare schemas.',
          );
          log('tgm doctor\ntgm pull\ntgm check');
          return 1;
        }
      } finally {
        reader.close();
      }
    }
    if (
      outcome !== undefined &&
      (flow !== 'recover' ||
        typeof outcome !== 'string' ||
        !['applied', 'rolled-back', 'unknown'].includes(outcome))
    ) {
      errorLog(m.badArguments);
      return 1;
    }
    const steps =
      flow === 'adopt'
        ? [
            'tgm doctor',
            'tgm pull --out proposed.mts',
            'tgm check',
            'tgm baseline -n initial',
            'tgm validate',
          ]
        : flow === 'prepare'
          ? [
              'tgm preflight',
              'tgm plan --pending --out review.json',
              'tgm verify --target METHOD --plan review.json',
              'tgm deploy --require-plan review.json.verified.json',
            ]
          : flow === 'recover'
            ? [
                'tgm status',
                'tgm validate',
                ...(outcome === 'applied' || outcome === 'rolled-back'
                  ? [
                      `tgm resolve --${outcome} ID`,
                      'tgm validate',
                      'tgm plan --pending --out review.json',
                    ]
                  : []),
              ]
            : undefined;
    if (!steps) {
      errorLog(m.badArguments);
      return 1;
    }
    const guard = zh
      ? '仅显示命令。先核对目标、备份和实际结构。遇到差异或审批失败时停止。仅在确认实际结果后选择一种 resolve。'
      : 'Preview only. Verify target, backup and schema. Stop on drift or missing approval. Choose one resolution only after inspecting the outcome.';
    if (flow === 'recover' && steps.length === 2)
      steps.push(
        zh
          ? '结果未知时停止。核实后用 --outcome applied 或 --outcome rolled-back 重新查看。'
          : 'Stop if unknown. After verification rerun with --outcome applied or --outcome rolled-back.',
      );
    report?.({ summary: { flow, guard, steps } });
    log([guard, ...steps].join('\n'));
    return 0;
  }
  if (command === 'audit') {
    const file = flags.get('file');
    if (
      typeof file !== 'string' ||
      !file.trim() ||
      [...flags.keys()].some((k) => !['lang', 'json', 'file', 'digest'].includes(k))
    )
      throw diagnostic('audit_invalid');
    const summary = await audit(path.resolve(cwd, file), flags.get('digest'));
    report?.({ summary });
    log(JSON.stringify(summary));
    return 0;
  }
  if (command === 'attest') {
    const dir = flags.get('dir'),
      key = flags.get('public-key');
    if (
      typeof dir !== 'string' ||
      !dir.trim() ||
      typeof key !== 'string' ||
      !key.trim() ||
      [...flags.keys()].some((k) => !['lang', 'json', 'dir', 'public-key'].includes(k))
    )
      throw diagnostic('bundle_invalid');
    const { attest } = await import('./artifacts.js');
    const summary = await attest(path.resolve(cwd, dir), path.resolve(cwd, key));
    report?.({ summary });
    log(JSON.stringify(summary));
    return 0;
  }
  if (command === 'init') {
    if ([...flags.keys()].some((k) => !['lang', 'json', 'dialect'].includes(k))) return 1;
    const { initialize } = await import('./init.js');
    const summary = await initialize(cwd, flags.get('dialect'));
    log(JSON.stringify(summary));
    report?.({ summary });
    return 0;
  }
  const { config, path: configFile } = await loadConfig(
    cwd,
    typeof configFlag === 'string' ? configFlag : undefined,
    (configuredLanguage) => {
      const selected = lang === 'en' || lang === 'zh-CN' ? lang : configuredLanguage;
      m = messages(selected);
      options.onLanguage?.(selected);
    },
  );
  const language: CliLanguage =
    lang === 'en' || lang === 'zh-CN' ? lang : (config.language ?? 'en');
  m = messages(language);
  options.onLanguage?.(language);

  for (const flag of BOOLEAN_FLAGS) {
    if (flags.has(flag) && flags.get(flag) !== true) {
      errorLog(m.invalidOption(flag));
      return 1;
    }
  }
  const strict = flags.has('strict');
  if (strict && command !== 'status' && command !== 'deploy') {
    errorLog(m.strictOnly);
    return 1;
  }
  if (flags.has('create-only') && command !== 'dev') {
    errorLog(m.createOnlyDev);
    return 1;
  }

  if (flags.has('dry-run') && command !== 'push') {
    errorLog(m.dryRunPush);
    return 1;
  }

  const allowed: Record<string, string[]> = {
    data: [
      'keys',
      'delay-ms',
      'id',
      'script',
      'lockfile',
      'batches',
      'inputs',
      'preview',
      'digest',
    ],
    rollback: ['recovery', 'steps', 'to', 'preview', 'digest'],
    deploy: ['strict', 'require-plan', 'accept-risk'],
    fleet: ['tenants', 'concurrency', 'canary', 'require-plan', 'accept-risk'],
    catalog: ['schemas'],
    doctor: [],
    validate: [],
    status: ['strict'],
    check: [],
    dev: ['name', 'force', 'create-only'],
    push: ['force', 'dry-run'],
    baseline: ['name'],
    resolve: ['applied', 'rolled-back'],
  };
  for (const [flag, value] of flags) {
    if (
      (allowed[command] &&
        !['config', 'lang', 'detail', 'json', ...allowed[command]].includes(flag)) ||
      (flag === 'name' && (value === true || !value.trim()))
    ) {
      errorLog(m.badArguments);
      return 1;
    }
  }
  if ((command === 'dev' || command === 'push') && config.renames?.length)
    throw diagnostic('rename_requires_generate');
  if (command === 'data' && flags.has('preview')) {
    const { id, digest } = await dataInputs(cwd, flags);
    report?.({ summary: { id, digest } });
    log(JSON.stringify({ id, digest }));
    return 0;
  }
  if (command === 'fleet') {
    const { fleet } = await import('./fleet.js');
    const summary = await fleet(config, cwd, flags);
    report?.({ summary, reason: 'fleet_failed' });
    log(JSON.stringify(summary));
    return summary.retry.length ? 1 : 0;
  }
  if (command === 'doctor') {
    const { doctor } = await import('./doctor.js');
    const summary = await doctor({ ...config, language }, cwd);
    for (const c of summary.checks) log([c.status, c.name, c.hint].filter(Boolean).join(' '));
    report?.({ summary, reason: 'diagnostic_failed' });
    return summary.checks.some((c) => c.status === 'fail') ? 1 : 0;
  }
  if (workflowCommands.includes(command))
    return workflow(command, flags, { ...config, language }, cwd, log, report);
  if (command === 'seed') {
    for (const flag of flags.keys()) {
      if (!['config', 'lang', 'detail', 'json'].includes(flag)) {
        errorLog(m.seedOption(flag));
        return 1;
      }
    }
    if (config.seed === undefined) {
      errorLog(m.seedMissing);
      return 1;
    }
    if (detail) log(m.config(configFile));
    await authorizeWrite(config, {
      operation: 'seed',
      source: 'cli',
      dialect: config.dialect ?? 'postgres',
      schema: config.schema,
    });
    log(m.seedStarted);
    const code = await runSeed(config.seed, cwd, passthrough, !!report);
    report?.({ summary: { seedExitCode: code } });
    if (code === 0) log(m.seedCompleted);
    else errorLog(m.seedFailed(code));
    return code;
  }

  const required = flags.has('require-plan')
    ? manifestPath(cwd, flags.get('require-plan'))
    : undefined;
  if (
    flags.has('accept-risk') &&
    (!required || !/^[a-f0-9]{64}$/.test(String(flags.get('accept-risk'))))
  )
    throw diagnostic('plan_path');
  const observer = telemetry(cwd, null, config.auditSink);
  if (['deploy', 'rollback', 'data'].includes(command) && !flags.has('preview'))
    progress.metrics = observer.metrics;
  const runtime = await createRuntime(config, cwd, {
    source: 'cli',
    signed: observer.signed,
    metrics: observer.metrics,
    confirm:
      options.confirm ??
      (report ? async () => flags.has('force') : makeConfirm(flags.has('force'), errorLog, m)),
    driftLanguage: language,
    readOnly:
      (command === 'rollback' && flags.has('preview')) ||
      command === 'catalog' ||
      command === 'check' ||
      command === 'status' ||
      command === 'validate' ||
      flags.has('dry-run'),
    onProgress: (event: MigrationProgress) => {
      if (event.kind === 'migration-start') {
        options.signal?.throwIfAborted();
        progress.current = event.id;
      }
      try {
        options.onProgress?.(event);
      } catch {
        /* Observers cannot change the outcome of applied SQL. */
      }
      if (event.kind === 'migration-applied') {
        progress.applied.push(event.id);
        progress.current = undefined;
      }
      if (event.kind === 'data-condition') errorLog(m.dataCondition(event.table));
      else if (detail) reportProgress(event, log, m);
    },
  });
  const dbLabel = describeDatabase(config, m);

  try {
    if (detail) {
      log(m.config(configFile));
      log(m.target(dbLabel));
    }
    switch (command) {
      case 'catalog': {
        const schemas = flags.get('schemas');
        if (typeof schemas !== 'string') throw diagnostic('native_unsupported', 'schemas');
        const { nativeCatalog } = await import('./native-objects.js');
        const objects = await nativeCatalog(
          runtime.executor,
          config.dialect ?? 'postgres',
          schemas.split(','),
        );
        log(JSON.stringify(objects));
        report?.({
          summary: {
            objects: objects.map((o) => ({ schema: o.schema, kind: o.kind, count: o.rows.length })),
          },
        });
        return 0;
      }
      case 'data': {
        const summary = await observer.track('data', async () =>
          runtime.migrator.data(() => loadDataJob(cwd, flags)),
        );
        report?.({ summary });
        log(JSON.stringify(summary));
        return 0;
      }
      case 'rollback': {
        const steps = flags.get('steps'),
          to = flags.get('to'),
          digest = flags.get('digest'),
          preview = flags.has('preview');
        if (
          steps === true ||
          to === true ||
          digest === true ||
          (steps !== undefined && !/^[1-9]\d*$/.test(steps))
        )
          throw diagnostic('rollback_range');
        const executeRollback = () =>
          runtime.migrator.rollback({
            recovery: flags.has('recovery'),
            steps: steps === undefined ? undefined : Number(steps),
            to,
            digest,
            preview,
          });
        const result = await (preview
          ? executeRollback()
          : observer.track('rollback', executeRollback));
        report?.({
          summary: {
            preview,
            digest: result.digest,
            backups: result.backups,
            scripts: result.scripts.map(({ id, checksum }) => ({ id, checksum })),
          },
        });
        for (const script of result.scripts) {
          log(script.id);
          if (preview) log(script.sql);
        }
        log(result.digest);
        return 0;
      }
      case 'baseline': {
        const name = flags.get('name');
        const result = await runtime.migrator.baseline({
          name: typeof name === 'string' ? name : undefined,
        });
        report?.({ summary: { migrationId: result.migrationId } });
        log(m.baselineCreated(result.migrationId));
        return 0;
      }
      case 'dev':
        return await runDev(
          runtime,
          flags.get('name'),
          dbLabel,
          log,
          errorLog,
          m,
          detail,
          flags.has('create-only'),
          report,
        );
      case 'check': {
        const drift = await runtime.migrator.checkDrift();
        report?.({ drift });
        reportDrift(drift, dbLabel, log, errorLog, m, detail);
        if (drift.length > 0) return 1;
        log(m.checkPassed(dbLabel));
        return 0;
      }
      case 'deploy':
        return await observer.track(
          'deploy',
          () =>
            runDeploy(
              runtime,
              dbLabel,
              log,
              errorLog,
              m,
              detail,
              strict || !!required,
              report,
              required
                ? deploymentGuard(
                    config,
                    cwd,
                    runtime,
                    required,
                    flags.get('accept-risk'),
                    observer.verified,
                  )
                : undefined,
            ),
          (code) => code !== 0,
        );
      case 'push':
        return await runPush(
          runtime,
          dbLabel,
          log,
          errorLog,
          m,
          detail,
          flags.has('dry-run'),
          report,
        );
      case 'validate': {
        const result = await runtime.migrator.validate();
        report?.(result);
        log(m.validHistory(result.pending.length));
        return 0;
      }
      case 'status':
        return await runStatus(runtime, log, m, strict, report);
      case 'resolve':
        return await runResolve(runtime, flags, log, errorLog, m, report);
      default:
        return 1;
    }
  } catch (e) {
    if (e instanceof MigrationAbortedError) {
      // 取消意味着请求的操作没有完成。
      report?.({ summary: {}, reason: 'cancelled' });
      log(m.cancelled);
      return 1;
    }
    throw e;
  } finally {
    await runtime.close();
  }
}

function reportProgress(
  event: MigrationProgress,
  log: (message: string) => void,
  m: CliMessages,
): void {
  switch (event.kind) {
    case 'data-condition':
      break;
    case 'process-lock':
      log(m.detailProcessLock(event.path));
      break;
    case 'database-lock':
      log(m.detailDatabaseLock(event.key));
      break;
    case 'sql':
      log(m.detailSql(event.sql));
      break;
    case 'migration-start':
      log(m.detailMigration(event.id));
      break;
    case 'migration-applied':
      log(m.detailApplied(event.id));
      break;
  }
}

async function runDev(
  runtime: Runtime,
  name: string | true | undefined,
  dbLabel: string,
  log: (message: string) => void,
  errorLog: (message: string) => void,
  m: CliMessages,
  detail: boolean,
  createOnly: boolean,
  report?: Report,
): Promise<number> {
  // name 可选：不给就用纯时间戳命名（由 migrator 层的 generateMigrationId 负责）
  const migrationName = typeof name === 'string' ? name.trim() : '';
  const result = await runtime.migrator.dev({ name: migrationName, createOnly });
  report?.({
    summary: {
      migrationId: result.migrationId ?? null,
      applied: result.applied,
      drift: result.drift.map(({ table }) => ({ table })),
    },
  });
  if (result.migrationId != null && createOnly) {
    log(m.devCreated(result.migrationId));
    return 0;
  }
  if (!result.applied) {
    if (result.drift.length) reportDrift(result.drift, dbLabel, log, errorLog, m, detail);
    else log(m.devNoop(dbLabel));
    return 0;
  }
  log(m.devApplied(result.migrationId!, dbLabel));
  reportDrift(result.drift, dbLabel, log, errorLog, m, detail);
  return 0;
}

async function runDeploy(
  runtime: Runtime,
  dbLabel: string,
  log: (message: string) => void,
  errorLog: (message: string) => void,
  m: CliMessages,
  detail: boolean,
  strict: boolean,
  report?: Report,
  guard?: ReturnType<typeof deploymentGuard>,
): Promise<number> {
  const result = await runtime.migrator.deploy(guard);
  report?.(result);
  if (result.applied.length === 0) {
    log(m.deployNoop(dbLabel));
  } else {
    log(m.deployApplied(result.applied.length, dbLabel));
  }
  if (detail && result.skipped > 0) log(m.detailSkipped(result.skipped));
  reportDrift(result.drift, dbLabel, log, errorLog, m, detail);
  if (strict && result.drift.length > 0) {
    errorLog(m.strictDrift(result.applied.join(', ')));
    return 1;
  }
  return 0;
}

async function runPush(
  runtime: Runtime,
  dbLabel: string,
  log: (message: string) => void,
  errorLog: (message: string) => void,
  m: CliMessages,
  detail: boolean,
  dryRun: boolean,
  report?: Report,
): Promise<number> {
  const result = await runtime.migrator.push({ dryRun });
  report?.({
    summary: {
      dryRun,
      statementCount: result.statements.length,
      drift: result.drift.map(({ table }) => ({ table })),
    },
    reason: 'drift',
  });
  if (dryRun) {
    for (const sql of result.statements) log(sql);
    if (!result.statements.length) log(m.pushNoop(dbLabel));
    return 0;
  }
  if (result.statements.length === 0) {
    log(m.pushNoop(dbLabel));
  } else {
    log(m.pushApplied(result.statements.length, dbLabel));
  }
  reportDrift(result.drift, dbLabel, log, errorLog, m, detail);
  return result.drift.length ? 1 : 0;
}

/** 数据库的可读标识（用于对账消息里指认「哪个库」） */
function describeDatabase(config: MigrateConfig, m: CliMessages): string {
  const dialect = config.dialect ?? 'postgres';
  if (dialect === 'sqlite') return `sqlite ${config.database.file ?? ':memory:'}`;
  const database =
    config.database.database ??
    (dialect === 'oracle' && config.database.connectionString == null ? 'FREEPDB1' : undefined);
  const schema =
    config.schema ??
    (dialect === 'mssql'
      ? 'dbo'
      : dialect === 'postgres'
        ? 'public'
        : dialect === 'oracle'
          ? config.database.user
          : undefined);
  return [
    dialect,
    database ??
      (config.database.connectionString ? m.connectionStringLabel : m.defaultDatabaseLabel),
    schema,
  ]
    .filter((part) => part != null && part !== '')
    .join('/');
}

/**
 * 报告受管理的差异，不隐藏尚未证明等价的 CHECK 差异。
 */
function reportDrift(
  drift: ReadonlyArray<SchemaDrift>,
  dbLabel: string,
  log: (message: string) => void,
  errorLog: (message: string) => void,
  m: CliMessages,
  detail: boolean,
): void {
  const abnormal = abnormalDrift(drift);
  const knownCount = drift.length - abnormal.length;

  if (abnormal.length > 0) {
    errorLog(m.drift(dbLabel));
    for (const item of abnormal) {
      errorLog(m.driftTable(item.table, item.summary));
    }
    errorLog(m.driftHint);
  }
  if (detail && knownCount > 0) {
    log(m.knownDrift(knownCount));
  }
}

async function runStatus(
  runtime: Runtime,
  log: (message: string) => void,
  m: CliMessages,
  strict: boolean,
  report?: Report,
): Promise<number> {
  const status = strict ? await runtime.migrator.validate() : await runtime.migrator.status();
  report?.(status);
  if (status.applied.length === 0 && status.pending.length === 0) {
    log(m.noMigrations);
    return 0;
  }
  if (status.applied.length > 0) {
    log(m.appliedHeading);
    for (const applied of status.applied) {
      log(
        `  ${applied.id}  ${applied.appliedAt.toISOString()}${applied.failed ? `  [${m.failed}]` : ''}`,
      );
    }
  }
  if (status.pending.length > 0) {
    log(m.pendingHeading);
    for (const id of status.pending) {
      log(`  ${id}`);
    }
  } else {
    log(m.noPending);
  }
  return strict && status.pending.length > 0 ? 1 : 0;
}

/** 手工修正迁移状态（失败后的恢复途径） */
async function runResolve(
  runtime: Runtime,
  flags: ReadonlyMap<string, string | true>,
  log: (message: string) => void,
  errorLog: (message: string) => void,
  m: CliMessages,
  report?: Report,
): Promise<number> {
  const applied = flags.get('applied');
  const rolledBack = flags.get('rolled-back');

  if (applied != null && rolledBack != null) {
    errorLog(m.resolveConflict);
    return 1;
  }
  if (typeof applied === 'string') {
    await runtime.migrator.resolve({ migration: applied, action: 'applied' });
    report?.({ summary: { migrationId: applied, action: 'applied' } });
    log(m.resolvedApplied(applied));
    return 0;
  }
  if (typeof rolledBack === 'string') {
    await runtime.migrator.resolve({ migration: rolledBack, action: 'rolled-back' });
    report?.({ summary: { migrationId: rolledBack, action: 'rolled-back' } });
    log(m.resolvedRolledBack(rolledBack));
    return 0;
  }
  errorLog(m.resolveRequired);
  return 1;
}

/** 破坏性变更的交互确认；`--force` 或非 TTY 下直接放行/拒绝 */
function makeConfirm(
  force: boolean,
  errorLog: (message: string) => void,
  m: CliMessages,
): (diff: Diff) => Promise<boolean> {
  return async (diff: Diff): Promise<boolean> => {
    if (force) {
      return true;
    }
    printDestructive(diff.destructive, errorLog, m);
    if (!process.stdin.isTTY) {
      errorLog(m.nonInteractive);
      return false;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(m.confirm)).trim().toLowerCase();
      return answer === 'y' || answer === 'yes';
    } finally {
      rl.close();
    }
  };
}

function printDestructive(
  changes: ReadonlyArray<DestructiveChange>,
  errorLog: (message: string) => void,
  m: CliMessages,
): void {
  errorLog(m.destructive);
  for (const change of changes) {
    switch (change.kind) {
      case 'DROP_TABLE':
        errorLog(m.dropTable(change.table));
        break;
      case 'DROP_COLUMN':
        errorLog(m.dropColumn(change.table, change.column));
        break;
      case 'DROP_INDEX':
        errorLog(m.dropIndex(change.table, change.index));
        break;
      case 'ALTER_COLUMN':
        errorLog(m.alterColumn(change.table, change.column, change.type));
        break;
    }
  }
}
