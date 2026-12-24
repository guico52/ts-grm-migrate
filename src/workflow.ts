import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { branchPlan } from './branches.js';
import { bindConstraintNames, checkpoint, publishCheckpoint } from './checkpoints.js';
import type { Report } from './cli/json.js';
import type { MigrateConfig } from './config.js';
import { progressSQL } from './data.js';
import { dependencyGraph, historyState } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import { SchemaDiffer } from './differ.js';
import { draftBase, loadDraft, saveDraft, withDraftFiles } from './drafts.js';
import { describeDiff } from './drift.js';
import { onlinePlan, reverse } from './evolution.js';
import { fieldRenames, recordFields } from './field-history.js';
import { stateSnapshot } from './graph-snapshot.js';
import { acquireProcessLock } from './lock.js';
import { assertFiles, manifest, manifestPath, matchManifest, writeManifest } from './manifest.js';
import { nextMigrationId, toSqlFile } from './migrator.js';
import { historyName, ownership } from './ownership.js';
import { assessImpact, inspectRisks, planRisks } from './planner.js';
import { pull } from './pull.js';
import { renameSchema } from './rename.js';
import { replayTarget } from './replay.js';
import { reviewFile } from './review.js';
import {
  createRuntime,
  DEFAULT_LOCK_PATH,
  DEFAULT_MIGRATIONS_DIR,
  offlineTools,
  type Runtime,
} from './runtime.js';
import { sqlTokens } from './schema/checks.js';
import type { Schema } from './schema/model.js';
import { squash, transition } from './squash.js';
import { checksumOf, DEFAULT_HISTORY_TABLE, FileMigrationStore } from './store.js';
import { createTableMatcher } from './table-filter.js';

export function managed(schema: Schema, config: MigrateConfig): Schema {
  const excluded = createTableMatcher(ownership(config));
  const tables = schema.tables.filter((t) => !excluded(t.name));
  for (const t of tables) {
    if (t.name === DEFAULT_HISTORY_TABLE) throw diagnostic('flow_workflow_1');
    for (const c of t.constraints)
      if (
        c.kind === 'FOREIGN_KEY' &&
        excluded(c.referencedTable) &&
        !config.project?.references?.includes(c.referencedTable)
      )
        throw diagnostic('flow_workflow_2', t.name, c.referencedTable);
  }
  return { tables };
}
export async function actual(
  runtime: Runtime,
  config: MigrateConfig,
  onExcludedReference?: (table: string, target: string) => void,
) {
  return runtime.introspector.introspect({
    onExcludedReference,
    excludeTables: [...(ownership(config) ?? []), historyName(config)],
  });
}

export const workflowCommands = [
  'preflight',
  'sandbox',
  'reconcile',
  'rehearse',
  'central',
  'central-check',
  'central-history',
  'reverse',
  'review',
  'ci',
  'graph',
  'heads',
  'join',
  'transition',
  'squash',
  'bundle',
  'conflicts',
  'rebase',
  'finalize',
  'lint',
  'pull',
  'verify',
  'generate',
  'diff',
  'history',
  'plan',
  'create',
];
export async function workflow(
  command: string,
  flags: ReadonlyMap<string, true | string>,
  config: MigrateConfig,
  cwd: string,
  log: (s: string) => void,
  report?: Report,
) {
  const dir = path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  const dialect = config.dialect ?? 'postgres';
  const store = new FileMigrationStore(dir, dialect);
  const differ = new SchemaDiffer(dialect);
  const compare = (title: string, from: Schema, to: Schema) => {
    const differences = describeDiff(differ.diff(from, to), config.language ?? 'en');
    for (const d of differences) log(`${title} | ${d.table}: ${d.summary}`);
    return differences.length;
  };
  const allowed: Record<string, string[]> = {
    preflight: [],
    sandbox: ['target', 'fixture', 'assert'],
    reconcile: [],
    'central-history': [],
    central: ['app-version', 'artifact', 'source', 'baseline', 'target', 'accept-risk', 'intents'],
    'central-check': ['baseline', 'intents'],
    rehearse: ['through', 'fixture', 'assert', 'target'],
    reverse: ['target', 'write'],
    review: [],
    ci: ['target', 'accept-risk'],
    heads: [],
    join: ['name'],
    transition: ['other', 'preview'],
    squash: ['through', 'out', 'preview', 'mode', 'target'],
    bundle: ['plan', 'out', 'offline', 'sign-key', 'format', 'accept-risk'],
    conflicts: ['other'],
    rebase: ['other', 'unpublished', 'target'],
    pull: ['strategy', 'split', 'tables', 'schema', 'out', 'write', 'merge'],
    verify: ['target', 'init-snapshot', 'plan'],
    generate: ['epoch', 'intents', 'name', 'preview', 'from', 'interactive', 'draft'],
    finalize: ['id', 'target'],
    plan: ['offline', 'pending', 'out', 'online'],
    lint: ['sarif'],
    graph: ['out', 'other', 'left', 'right'],
    create: ['name', 'rollback', 'keys', 'progress-table'],
    history: ['markdown'],
    diff: [],
  };
  for (const key of flags.keys())
    if (!['config', 'lang', 'detail', 'json', ...allowed[command]!].includes(key))
      throw diagnostic('flow_workflow_3', key, command);
  const lock = await acquireProcessLock(path.resolve(cwd, config.lockPath ?? DEFAULT_LOCK_PATH));
  try {
    if (command === 'sandbox') {
      const { assertQuery } = await import('./policy.js');
      const { readFile } = await import('node:fs/promises');
      const read = async (name: string) => {
        const file = flags.get(name);
        if (file === undefined) return;
        if (typeof file !== 'string' || !file.trim()) throw diagnostic('rehearsal_invalid');
        const sql = (await readFile(path.resolve(cwd, file), 'utf8')).trim();
        if (
          !sql ||
          (dialect === 'sqlite' &&
            sqlTokens(sql, dialect).some((t) => /^(attach|vacuum|load_extension)$/i.test(t)))
        )
          throw diagnostic('rehearsal_invalid');
        return sql;
      };
      const fixture = await read('fixture');
      const assertion = (await read('assert'))?.replace(/;$/, '');
      if (assertion !== undefined && (!/^select\s/i.test(assertion) || assertion.includes(';')))
        throw diagnostic('rehearsal_invalid');
      return await replayTarget(config, cwd, flags.get('target'), async (runtime) => {
        const model = managed(await runtime.targetSchema(), config);
        const ddl = runtime.ddl.createStatements(model);
        if (ddl.length) await runtime.executor.executeStatements(ddl);
        if (fixture) await runtime.executor.executeStatements([fixture]);
        await assertQuery(runtime.executor, assertion, 'sandbox');
        const differences = compare('sandbox → model', await actual(runtime, config), model);
        const summary = { differences, tables: model.tables.length, isolated: true };
        log(JSON.stringify(summary));
        report?.({ summary, reason: 'drift' });
        return differences ? 1 : 0;
      });
    }
    if (command === 'pull') return await pull(config, cwd, flags, log, report);
    if (
      (command === 'plan' && flags.has('out') && !flags.has('pending')) ||
      (flags.has('plan') && flags.has('init-snapshot'))
    )
      throw diagnostic('plan_path');
    if (flags.has('draft') && flags.has('preview')) throw diagnostic('draft_invalid');
    const base = flags.get('from');
    if (base !== undefined && (!flags.has('preview') || typeof base !== 'string'))
      throw diagnostic('flow_workflow_8');
    const { files, points } = await store.loadHistory(base);
    if (command === 'central-history') {
      const { historyDigest, provenance } = await import('./central.js');
      const summary = {
        baseline: await historyDigest(dir, files),
        history: await provenance(dir, files),
      };
      report?.({ summary });
      log(JSON.stringify(summary));
      return 0;
    }
    if (command === 'central' || command === 'central-check') {
      const { central } = await import('./central.js');
      const { ok, sql, ...summary } = await central(
        config,
        cwd,
        dir,
        files,
        flags,
        command === 'central-check',
      );
      log(JSON.stringify(summary));
      if (sql) log(sql);
      report?.({ summary, reason: 'review_required' });
      return ok ? 0 : 1;
    }
    if (command === 'rehearse') {
      const { rehearse } = await import('./rehearse.js');
      const summary = await rehearse(config, cwd, files, flags);
      log(JSON.stringify(summary));
      report?.({ summary, reason: 'risk' });
      return summary.changed.length || summary.driftCount || summary.unverifiedBaseJobs.length
        ? 1
        : 0;
    }
    const graphInfo = dependencyGraph(files);
    if (command === 'heads') {
      const summary = {
        version: 1,
        heads: graphInfo.heads,
        parents: Object.fromEntries(graphInfo.parents),
      };
      log(JSON.stringify(summary));
      report?.({ summary });
      return 0;
    }
    if (command === 'join') {
      if (graphInfo.heads.length < 2 || flags.get('name') === true) throw diagnostic('dag_invalid');
      const id = nextMigrationId(files, String(flags.get('name') ?? 'join'));
      const sql = `-- tgm-parents-v1 ${JSON.stringify(graphInfo.heads)}\nselect 1${dialect === 'oracle' ? ' from dual' : ''};\n`;
      const node = { id, sortKey: id, sql, checksum: checksumOf(sql) };
      const merged = stateSnapshot(
        files,
        points,
        files.map((f) => f.id),
      );
      if (merged) await publishCheckpoint(dir, checkpoint([...files, node], dialect, merged), sql);
      else await store.write(node);
      log(id);
      report?.({ summary: { migrationId: id, parents: graphInfo.heads } });
      return 0;
    }
    if (
      graphInfo.heads.length > 1 &&
      ['generate', 'create', 'finalize', 'reverse', 'verify', 'ci'].includes(command)
    )
      throw diagnostic('dag_invalid');
    if (graphInfo.explicit && ['squash', 'rebase', 'conflicts'].includes(command))
      throw diagnostic('dag_invalid');
    if (command === 'conflicts' || command === 'rebase') {
      const summary = await branchPlan(
        config,
        cwd,
        dir,
        files,
        points,
        flags,
        command === 'rebase',
      );
      log(JSON.stringify(summary));
      report?.({ summary, reason: 'conflict' });
      return summary.conflicts.length ? 1 : 0;
    }
    if (command === 'reverse') {
      const { sql, ...summary } = {
        sql: undefined as string | undefined,
        ...(await reverse(
          config,
          cwd,
          dir,
          files,
          points,
          flags.get('target'),
          flags.has('write'),
        )),
      };
      log(JSON.stringify(summary));
      if (sql) log(sql);
      report?.({ summary, reason: 'review_required' });
      return summary.manual ? 1 : 0;
    }
    if (command === 'bundle') {
      if (
        config.deploymentPolicy ||
        config.project !== undefined ||
        config.auditSink !== undefined ||
        config.signedApproval !== undefined ||
        config.writePolicy !== undefined ||
        config.verifyTarget !== undefined
      )
        throw diagnostic('policy_denied');
      const out = flags.get('out');
      if (typeof out !== 'string' || !out.trim()) throw diagnostic('bundle_invalid');
      const key = flags.get('sign-key');
      if (key !== undefined && (typeof key !== 'string' || !key.trim()))
        throw diagnostic('bundle_invalid');
      if (flags.has('format')) {
        if (
          flags.get('format') !== 'sql' ||
          (dialect !== 'postgres' && dialect !== 'mssql') ||
          key ||
          flags.has('offline') ||
          !out.endsWith('.sql')
        )
          throw diagnostic('bundle_invalid');
        const { idempotent, sqlServerBundle } = await import('./artifacts.js');
        const model = managed(await offlineTools(config, cwd).targetSchema(), config);
        const plan = await matchManifest(manifestPath(cwd, flags.get('plan')), true, (n) =>
          manifest(config, files, points, n, model),
        );
        if (flags.get('accept-risk') !== plan.digest) throw diagnostic('plan_changed');
        const sql = (dialect === 'mssql' ? sqlServerBundle : idempotent)(files, config.schema);
        await writeFile(path.resolve(cwd, out), sql, { flag: 'wx' });
        const summary = { checksum: checksumOf(sql), digest: plan.digest };
        report?.({ summary });
        log(JSON.stringify(summary));
        return 0;
      }
      const { buildBundle } = await import('./bundle.js');
      const summary = await buildBundle(
        config,
        path.resolve(cwd, out),
        manifestPath(cwd, flags.get('plan')),
        files,
        points,
        managed(await offlineTools(config, cwd).targetSchema(), config),
        { offline: flags.has('offline'), key: key ? path.resolve(cwd, key) : undefined },
      );
      log(JSON.stringify(summary));
      report?.({ summary });
      return 0;
    }
    if (command === 'transition') {
      const summary = await transition(
        config,
        cwd,
        files,
        flags.get('other'),
        flags.has('preview'),
      );
      log(JSON.stringify(summary));
      report?.({ summary });
      return 0;
    }
    if (command === 'squash') {
      const summary = await squash(files, points, config, cwd, flags);
      log(JSON.stringify(summary));
      report?.({ summary });
      return 0;
    }
    if (command === 'graph') {
      const { graph } = await import('./reports.js');
      const summary = await graph(cwd, files, points, dialect, flags);
      log(JSON.stringify(summary));
      report?.({ summary });
      return 0;
    }
    const head = files.at(-1);
    const last = head && points.get(head.id);
    const excluded = createTableMatcher(ownership(config));
    const inbound = new Map<string, string>();
    const remember = (table: string, target: string) => {
      inbound.set(target, table);
    };
    const scope = (source: Schema) => {
      for (const table of source.tables)
        if (excluded(table.name))
          for (const c of table.constraints)
            if (c.kind === 'FOREIGN_KEY') remember(table.name, c.referencedTable);
      return managed(source, config);
    };
    const protect = (
      diff: ReturnType<SchemaDiffer['diff']>,
      renamedTables: ReadonlySet<string>,
    ) => {
      for (const [target, table] of inbound) {
        if (excluded(target)) continue;
        if (
          diff.changes.some((c) => c.kind !== 'CREATE_TABLE' && c.table === target) ||
          renamedTables.has(target)
        )
          throw diagnostic('exclude_reference', table, target);
      }
    };
    const empty = { tables: [] };
    if (command === 'review' || command === 'ci') {
      const model = managed(await offlineTools(config, cwd).targetSchema(), config);
      const { digest, pending: reviews } = manifest(config, files, points, 0, model);
      const differences = last
        ? compare('snapshot → model', managed(last, config), model)
        : head
          ? null
          : compare('root → model', empty, model);
      const requiresReview = reviews.some((r) => r.requiresReview);
      const accepted = flags.get('accept-risk');
      const blocked = requiresReview
        ? accepted !== digest
        : accepted !== undefined && accepted !== digest;
      log(JSON.stringify({ reviews, digest, differences }));
      report?.({
        summary: { reviews, digest, differences, requiresReview },
        reason: differences ? 'drift' : 'review_required',
      });
      if (differences || blocked) return 1;
      if (command === 'review') return 0;
      // Continue into the existing isolated replay while holding the same project lock.
    }
    if (command === 'create') {
      const name = flags.get('name');
      if (typeof name !== 'string' || !name.trim()) throw diagnostic('flow_workflow_4');
      const id = nextMigrationId(files, name);
      if (head && id <= head.id) throw diagnostic('flow_workflow_5');
      if (flags.has('keys') && !flags.has('progress-table')) throw diagnostic('data_invalid');
      const progress = flags.has('keys')
        ? progressSQL.replace('finished int', 'position_key varchar(1000),finished int')
        : progressSQL;
      const sql = flags.has('progress-table') ? `${progress}\n` : '-- Add reviewed SQL here.\n';
      await store.write({ id, sortKey: id, sql, checksum: checksumOf(sql) });
      if (flags.has('rollback')) {
        await mkdir(path.join(dir, 'rollback'), { recursive: true });
        await writeFile(path.join(dir, 'rollback', `${id}.sql`), '-- Manual recovery only.\n', {
          flag: 'wx',
        });
      }
      report?.({ summary: { migrationId: id } });
      log(id);
      return 0;
    }
    if (command === 'history') {
      report?.({
        summary: {
          baseline: await (await import('./central.js')).historyDigest(dir, files),
          history: files.map(({ id, checksum }) => ({ id, checksum, snapshot: points.has(id) })),
        },
      });
      let previous: Schema | undefined = empty;
      if (flags.has('markdown'))
        log('| Migration | SHA-256 | Snapshot | Changes |\n|---|---|---|---|');
      for (const file of files) {
        const point = points.get(file.id);
        const changes =
          point && previous
            ? describeDiff(differ.diff(previous, point), config.language ?? 'en')
                .map((d) => `${d.table}: ${d.summary}`)
                .join(', ') || '='
            : point
              ? 'checkpoint'
              : 'SQL';
        const row = [
          file.id,
          file.checksum.slice(0, 12),
          file.snapshotPath?.split(path.sep).join('/') ?? '-',
          changes,
        ];
        log(
          flags.has('markdown')
            ? `| ${row.map((x) => x.replace(/[|<>\r\n]/g, ' ')).join(' | ')} |`
            : row.join('  '),
        );
        previous = point;
      }
      return 0;
    }
    if (command === 'lint' || (command === 'plan' && flags.has('pending'))) {
      if (flags.has('offline')) throw diagnostic('flow_workflow_3', 'offline', command);
      let start: string[] = [];
      if (command === 'plan') {
        const runtime = await createRuntime(config, cwd, { readOnly: true });
        try {
          start = (await runtime.migrator.validate(files)).applied.map((a) => a.id);
        } finally {
          await runtime.close();
        }
      }
      const selected = historyState(files, start).pending;
      const reviews = selected.map((file) => reviewFile(file, dialect));
      if (flags.has('sarif')) {
        const { sarif } = await import('./reports.js');
        await sarif(cwd, dir, flags.get('sarif'), selected, reviews);
      }
      report?.({ summary: { reviews }, reason: 'review_required' });
      log(command === 'lint' ? 'SQL lint' : 'Pending SQL');
      for (const [i, review] of reviews.entries()) {
        log(
          [
            review.id,
            review.checksum,
            ...review.statements.map((s, j) => `#${j + 1} ${s} [${review.levels[j]}]`),
          ].join('  '),
        );
        if (command === 'plan') log(selected[i]!.sql);
      }
      if (flags.has('out')) {
        const plan = manifest(
          config,
          files,
          points,
          start,
          managed(await offlineTools(config, cwd).targetSchema(), config),
        );
        await writeManifest(manifestPath(cwd, flags.get('out')), plan, false);
        report?.({ summary: { digest: plan.digest }, reason: 'review_required' });
        log(plan.digest);
      }
      return reviews.some((r) => r.requiresReview) ? 1 : 0;
    }
    if (command === 'plan' || command === 'preflight') {
      const offline = flags.has('offline');
      const runtime = offline ? undefined : await createRuntime(config, cwd, { readOnly: true });
      try {
        const tools = runtime ?? offlineTools(config, cwd);
        const source = runtime ? await actual(runtime, config, remember) : head ? last : empty;
        if (!source) throw diagnostic('flow_workflow_6');
        const model = managed(await tools.targetSchema(), config);
        const ids =
          runtime &&
          (command === 'preflight' || model.tables.some((t) => t.columns.some((c) => c.renameFrom)))
            ? (await runtime.migrator.validate(files)).applied.map((a) => a.id)
            : undefined;
        const revision = ids?.length ? stateSnapshot(files, points, ids) : source;
        if (!revision && model.tables.some((t) => t.columns.some((c) => c.renameFrom)))
          throw diagnostic('rename_invalid');
        const {
          from,
          sql: renames,
          renamedTables,
          applied,
        } = await renameSchema(
          scope(source),
          model,
          dialect,
          fieldRenames(revision ?? source, model, config.renames ?? []),
          false,
          config.schema,
        );
        const to = bindConstraintNames(from, model, dialect);
        const diff = differ.diff(from, to);
        protect(diff, renamedTables);
        if (!config.allowDropTables && diff.changes.some((c) => c.kind === 'DROP_TABLE'))
          throw diagnostic('flow_workflow_7');
        const risks = planRisks(
          diff,
          dialect,
          config.schema,
          applied,
          command === 'preflight' ? from : undefined,
        );
        if (runtime) await inspectRisks(risks, runtime.executor);
        if (command === 'preflight' && runtime) {
          const pending = historyState(files, ids!).pending;
          const { reviewPending } = await import('./review-pending.js');
          const { reviews, version } = await reviewPending(
            pending,
            dialect,
            runtime.executor,
            source.tables,
            config.schema,
          );
          const reviewRequired = reviews.filter((r) => r.requiresReview).length;
          const checks = risks.map(({ table, level, count, message }) => ({
            table,
            level,
            count,
            message,
          }));
          const summary = {
            checks,
            reviews,
            reviewRequired,
            serverMajor: version,
            blocked: checks.filter((r) => r.level === 'blocked').length,
            unknown: checks.filter((r) => r.level === 'unknown').length,
          };
          log(JSON.stringify(summary));
          report?.({ summary, reason: 'risk' });
          return reviewRequired || checks.some((r) => r.level !== 'clear') ? 1 : 0;
        }
        const { rollingPlan } = await import('./rolling.js');
        const rolling = rollingPlan(diff, applied);
        if (rolling.renames.length) log(JSON.stringify(rolling));
        const impacts = await assessImpact(
          diff,
          dialect,
          runtime?.executor,
          config.schema,
          applied,
        );
        const online = flags.has('online')
          ? await onlinePlan(diff, dialect, runtime?.executor)
          : undefined;
        if (online) log(JSON.stringify(online));
        for (const impact of impacts)
          log(
            `IMPACT ${impact.table} rows≈${impact.estimatedRows ?? 'unknown'} lock=${impact.lock} rewrite=${impact.rewrite} ${impact.advice}`,
          );
        report?.({
          summary: {
            rolling,
            impacts,
            online,
            risks: risks.map(({ table, count, level }) => ({ table, count, level })),
            changes: diff.changes.map((c) => c.kind),
          },
          reason: 'risk',
        });
        for (const r of risks)
          log(`${r.level.toUpperCase()} ${r.table} ${r.message} ${r.count ?? ''}`);
        log(toSqlFile([...renames, ...tools.ddl.statements(diff, { from, to })]));
        return risks.some((r) => r.level === 'blocked' || (!offline && r.level === 'unknown'))
          ? 1
          : 0;
      } finally {
        await runtime?.close();
      }
    }
    if (command === 'generate') {
      const source =
        base === undefined ? (head ? last : empty) : base === 'root' ? empty : points.get(base);
      if (!source) throw diagnostic('flow_workflow_9');
      const { targetSchema, ddl } = offlineTools(config, cwd);
      const model = managed(await targetSchema(), config);
      const epoch = flags.get('epoch');
      if (epoch !== undefined) {
        if (typeof epoch !== 'string' || !/^\d{12,13}$/.test(epoch))
          throw diagnostic('central_invalid');
        report?.({ summary: { modelDigest: checksumOf(JSON.stringify(model)) } });
      }
      const {
        from,
        sql: renames,
        renamedTables,
        applied,
      } = await renameSchema(
        scope(source),
        model,
        dialect,
        fieldRenames(source, model, config.renames ?? []),
        flags.has('interactive'),
        config.schema,
      );
      const to = bindConstraintNames(from, model, dialect);
      const diff = differ.diff(from, to);
      protect(diff, renamedTables);
      if (diff.changes.some((c) => c.kind === 'DROP_TABLE') && !config.allowDropTables)
        throw diagnostic('flow_workflow_10');
      if (flags.has('intents') && (flags.has('draft') || flags.has('from')))
        throw diagnostic('intent_invalid');
      const { planIntents } = await import('./intents.js');
      const intents = await planIntents(cwd, flags.get('intents'), files);
      if (intents.ids.length) report?.({ summary: { intents: intents.ids } });
      if (!diff.changes.length && !renames.length && !intents.ids.length) {
        report?.({ summary: { changed: false } });
        log('No model changes.');
        return 0;
      }
      const sql = toSqlFile([
        ...intents.before,
        ...renames,
        ...ddl.statements(diff, { from, to }),
        ...intents.after,
      ]);
      if (!sql.trim()) throw diagnostic('flow_workflow_11');
      report?.({
        summary: {
          changed: true,
          checksum: checksumOf(sql),
          changes: [
            ...applied.map((m) => ({ kind: m.table ? 'RENAME_COLUMN' : 'RENAME_TABLE', ...m })),
            ...diff.changes.map((c) => ({
              kind: c.kind,
              table: c.kind === 'CREATE_TABLE' ? c.table.name : c.table,
              ...(c.kind === 'ALTER_TABLE'
                ? {
                    columns: c.columns.map((col) => ({
                      kind: col.kind,
                      name: col.kind === 'ADD_COLUMN' ? col.column.name : col.column,
                    })),
                    indexes: c.indexes.map((i) => i.kind),
                    constraints: c.constraints.map((k) => k.kind),
                  }
                : {}),
            })),
          ],
        },
      });
      if (flags.has('preview')) {
        log(sql);
        return 0;
      }
      const name = flags.get('name');
      const change = diff.changes[0];
      const auto = (
        applied.length
          ? `rename_${applied[0]!.to}`
          : change
            ? `${change.kind.toLowerCase()}_${change.kind === 'CREATE_TABLE' ? change.table.name : change.table}`
            : 'intent'
      )
        .replace(/[^a-zA-Z0-9_]+/g, '_')
        .slice(0, 48);
      const id = nextMigrationId(
        files,
        typeof name === 'string' ? name : auto,
        epoch === undefined ? undefined : Number(epoch),
      );
      if (head && id <= head.id) throw diagnostic('flow_workflow_12', head.id);
      report?.({ summary: { migrationId: id, draft: flags.has('draft') } });
      if (flags.has('draft')) {
        await saveDraft(dir, id, draftBase(config, files, points, id), sql);
        log(id);
        return 0;
      }
      await publishCheckpoint(
        dir,
        checkpoint(
          [...files, { id, sortKey: id, sql, checksum: checksumOf(sql) }],
          dialect,
          recordFields(source, to, applied, id),
        ),
        sql,
      );
      log(`Generated ${id}.tgm/migration.sql and snapshot.json`);
      return 0;
    }
    if (command === 'diff' || command === 'reconcile') {
      const runtime = await createRuntime(config, cwd, { readOnly: true });
      try {
        const status = await runtime.migrator.validate(files);
        const ids = status.applied.map((a) => a.id);
        const { heads } = historyState(files, ids);
        const id = heads.join(',');
        const expected = stateSnapshot(files, points, ids);
        if (!expected) throw diagnostic('flow_workflow_13', id);
        if (command === 'reconcile') {
          const live = await actual(runtime, config);
          const model = managed(await runtime.targetSchema(), config);
          const official = head ? last : empty;
          if (!official || graphInfo.heads.length > 1) throw diagnostic('central_invalid');
          const localChanges = compare(
            'database → applied snapshot',
            live,
            managed(expected, config),
          );
          const differences = compare('database → official head', live, managed(official, config));
          const unpublished = compare('official head → model', managed(official, config), model);
          const pending = status.pending;
          const summary = {
            pending,
            localChanges,
            differences,
            unpublished,
            requiresReview: localChanges > 0 || unpublished > 0,
          };
          log(JSON.stringify(summary));
          report?.({ summary, reason: 'drift' });
          return summary.requiresReview || pending.length || differences ? 1 : 0;
        }
        const count = compare(
          'database → snapshot',
          await actual(runtime, config),
          managed(expected, config),
        );
        report?.({
          summary: { appliedHead: id || null, appliedHeads: heads, differences: count },
          reason: 'drift',
        });
        log(`${id || 'root'}: ${count} differences`);
        return count ? 1 : 0;
      } finally {
        await runtime.close();
      }
    }
    const draft =
      command === 'finalize'
        ? await loadDraft(dir, flags.get('id'), config, files, points)
        : undefined;
    const replayFiles = draft ? [...files, draft] : files;
    if (dialect === 'sqlite') {
      for (const file of replayFiles) {
        const tokens = sqlTokens(file.sql, 'sqlite');
        if (tokens.some((token) => /^(attach|vacuum)$/i.test(token)))
          throw diagnostic('sqlite_replay_external', file.id);
      }
    }
    const input = flags.has('plan') ? manifestPath(cwd, flags.get('plan')) : undefined;
    const targetModel = input
      ? managed(await offlineTools(config, cwd).targetSchema(), config)
      : undefined;
    const plan = input
      ? await matchManifest(input, false, (applied) =>
          manifest(config, files, points, applied, targetModel!),
        )
      : undefined;
    // The process lock pins the input files. Replay uses a separate lock inside its own target.
    const replay = (migrationsDir: string) =>
      replayTarget(
        { ...config, migrationsDir, lockPath: `${lock.path}.replay` },
        cwd,
        flags.get('target') ?? (command === 'ci' && dialect === 'sqlite' ? 'memory' : undefined),
        async (runtime, dataRequirements) => {
          const result = await runtime.migrator.deploy(async (loaded) =>
            assertFiles(replayFiles, loaded),
          );
          if (dataRequirements.size) {
            log(`Schema replay only | ${[...dataRequirements].join(', ')}`);
            report?.({ summary: { unverifiedDataJobs: [...dataRequirements] } });
          }
          const model = managed(await runtime.targetSchema(), config);
          const current = await actual(runtime, config);
          const count =
            last && !draft
              ? compare('replay → snapshot', current, managed(last, config)) +
                compare('snapshot → model', managed(last, config), model)
              : compare('replay → model', current, model);
          report?.({
            summary: {
              replayed: result.applied.length,
              differences: count,
              drift: result.drift.map(({ table }) => ({ table })),
            },
            reason: 'drift',
          });
          if (count || result.drift.length) return 1;
          if (draft) {
            const fresh = await store.loadHistory();
            const latest = await loadDraft(dir, draft.id, config, fresh.files, fresh.points);
            if (latest.checksum !== draft.checksum) throw diagnostic('draft_invalid');
            await publishCheckpoint(
              dir,
              checkpoint(
                replayFiles,
                dialect,
                recordFields(
                  last ?? empty,
                  bindConstraintNames(current, model, dialect),
                  fieldRenames(last ?? empty, model, config.renames ?? []),
                  draft.id,
                ),
              ),
              draft.sql,
            );
            report?.({ summary: { migrationId: draft.id, checksum: draft.checksum } });
            log(draft.id);
            return 0;
          }
          if (head && !last && flags.has('init-snapshot')) {
            await publishCheckpoint(
              dir,
              checkpoint(
                files,
                dialect,
                recordFields(empty, bindConstraintNames(current, model, dialect), [], head.id),
              ),
            );
            log(`Initialized ${head.id}.snapshot.json`);
          } else if (!last && points.size) throw diagnostic('flow_workflow_14');
          if (input && plan) {
            await writeManifest(`${input}.verified.json`, plan, true);
            report?.({ summary: { digest: plan.digest, verified: true } });
            log(plan.digest);
          }
          log(`Verified ${result.applied.length} migrations.`);
          return 0;
        },
      );
    return await (draft ? withDraftFiles(replayFiles, replay) : replay(dir));
  } finally {
    await lock.release();
  }
}

export function deploymentGuard(
  config: MigrateConfig,
  cwd: string,
  runtime: Runtime,
  file: string | undefined,
  approval: unknown,
  verified?: (hash: string, accepted: boolean) => Promise<void>,
) {
  return async (
    files: readonly import('./store.js').MigrationFile[],
    _count: number,
    applied: readonly string[],
  ) => {
    const dialect = config.dialect ?? 'postgres';
    const store = new FileMigrationStore(
      path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR),
      dialect,
    );
    const history = await store.loadHistory();
    assertFiles(files, history.files);
    if (file !== undefined) {
      const model = managed(await runtime.targetSchema(), config);
      const plan = await matchManifest(file, true, () =>
        manifest(config, files, history.points, applied, model),
      );
      await verified?.(plan.digest, approval === plan.digest);
      if (plan.pending.some((r) => r.requiresReview) && approval !== plan.digest)
        throw diagnostic('plan_risk', plan.digest);
    }
    const expected = stateSnapshot(files, history.points, applied);
    if (!expected) throw diagnostic('flow_workflow_13', applied.join(','));
    const diff = new SchemaDiffer(dialect).diff(
      await actual(runtime, config),
      managed(expected, config),
    );
    if (diff.changes.length) throw diagnostic('plan_drift');
  };
}
