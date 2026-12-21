import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { historyState } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import { SchemaDiffer } from './differ.js';
import { stateSnapshot } from './graph-snapshot.js';
import { manifestPath } from './manifest.js';
import { createRuntime, DEFAULT_LOCK_PATH, DEFAULT_MIGRATIONS_DIR } from './runtime.js';
import { FileMigrationStore } from './store.js';
import { type Metrics, telemetry } from './telemetry.js';
import { actual, deploymentGuard, managed } from './workflow.js';

interface Result {
  metrics?: Metrics;
  name: string;
  status: 'ok' | 'error' | 'drift' | 'unverified' | 'skipped';
  head?: string | null;
  heads?: string[];
  pending?: number;
  differences?: number;
  durationMs?: number;
}
export async function fleet(
  config: MigrateConfig,
  cwd: string,
  flags: ReadonlyMap<string, true | string>,
) {
  const selection = flags.get('tenants');
  const names = typeof selection === 'string' ? selection.split(',') : [];
  const limit = Number(flags.get('concurrency') ?? 1);
  const write = flags.has('require-plan');
  const canary = Number(flags.get('canary') ?? (write ? 1 : 0));
  const tenants = config.tenants;
  if (
    !tenants ||
    !names.length ||
    new Set(names).size !== names.length ||
    names.some(
      (n) => !/^\w[\w-]{0,63}$/.test(n) || !Object.hasOwn(tenants, n) || !tenants[n]?.database,
    ) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 32 ||
    flags.get('concurrency') === true ||
    flags.get('canary') === true ||
    !Number.isInteger(canary) ||
    canary > names.length ||
    (write ? canary < 1 : flags.has('canary') || flags.has('accept-risk'))
  )
    throw diagnostic('fleet_invalid');
  const plan = write ? manifestPath(cwd, flags.get('require-plan')) : undefined;
  const dialect = config.dialect ?? 'postgres';
  const { files, points } = await new FileMigrationStore(
    path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR),
    dialect,
  ).loadHistory();
  const results: Result[] = names.map((name) => ({ name, status: 'skipped' }));
  async function check(result: Result) {
    const start = Date.now();
    const { name } = result;
    const tenant = tenants![name]!;
    const target: MigrateConfig = {
      ...config,
      database: tenant.database,
      schema: tenant.schema ?? config.schema,
      lockPath: `${config.lockPath ?? DEFAULT_LOCK_PATH}.${name}`,
    };
    try {
      const observer = telemetry(cwd, null, config.auditSink, name);
      if (plan) result.metrics = observer.metrics;
      const runtime = await createRuntime(target, cwd, {
        source: 'fleet',
        tenant: name,
        signed: observer.signed,
        metrics: observer.metrics,
        readOnly: !write,
      });
      try {
        if (plan)
          await observer.track(
            'fleet',
            () =>
              runtime.migrator.deploy(
                deploymentGuard(
                  target,
                  cwd,
                  runtime,
                  plan,
                  flags.get('accept-risk'),
                  observer.verified,
                ),
              ),
            (res) => res.drift.length > 0,
          );
        const status = await runtime.migrator.validate(files);
        const ids = status.applied.map((a) => a.id);
        result.heads = historyState(files, ids).heads;
        result.head = result.heads.length === 1 ? result.heads[0]! : null;
        result.pending = status.pending.length;
        const expected = stateSnapshot(files, points, ids);
        if (!expected) {
          result.status = 'unverified';
          return;
        }
        const count = new SchemaDiffer(dialect).diff(
          await actual(runtime, target),
          managed(expected, target),
        ).changes.length;
        result.differences = count;
        result.status = count || (write && result.pending) ? 'drift' : 'ok';
      } finally {
        await runtime.close();
      }
    } catch {
      result.status = 'error';
    } finally {
      result.durationMs = Date.now() - start;
    }
  }
  async function group(list: Result[]) {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (next < list.length) await check(list[next++]!);
      }),
    );
  }
  const first = results.slice(0, canary);
  await group(first);
  if (first.every((r) => r.status === 'ok')) await group(results.slice(canary));
  return {
    mode: write ? 'deploy' : 'compare',
    results,
    retry: results.filter((r) => r.status !== 'ok').map((r) => r.name),
  };
}
