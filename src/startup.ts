import { loadConfig, type MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { manifestPath } from './manifest.js';
import { StartupMigrationError } from './recovery.js';
import { createRuntime } from './runtime.js';
import { telemetry } from './telemetry.js';
import { deploymentGuard } from './workflow.js';

/** Await before binding a port. Never generates SQL or resolves failed migrations. */
export async function migrateOnStart(
  options: {
    cwd?: string;
    lockRetries?: number;
    rolling?: import('./rolling.js').RollingPolicy;
    config?: MigrateConfig | string;
    requirePlan?: string;
    acceptRisk?: string;
    /** Trusted, read-only identity probe on the locked database session. */
    verifyTarget?: (db: import('./sql.js').SqlQueryable) => Promise<boolean>;
  } = {},
) {
  const retries = options.lockRetries ?? 0;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 20)
    throw diagnostic('lock_retries');
  const cwd = options.cwd ?? process.cwd();
  const config =
    typeof options.config === 'object'
      ? options.config
      : (await loadConfig(cwd, options.config)).config;
  const plan =
    options.requirePlan === undefined ? undefined : manifestPath(cwd, options.requirePlan);
  if (options.acceptRisk !== undefined && (!plan || !/^[a-f0-9]{64}$/.test(options.acceptRisk)))
    throw diagnostic('plan_path');
  if (options.verifyTarget !== undefined && typeof options.verifyTarget !== 'function')
    throw diagnostic('startup_target');
  const observer = telemetry(cwd, null, config.auditSink);
  const committed: string[] = [];
  let current: string | undefined;
  const runtime = await createRuntime(config, cwd, {
    source: 'startup',
    lockRetries: retries,
    signed: observer.signed,
    metrics: observer.metrics,
    onProgress(event) {
      if (event.kind === 'migration-start') current = event.id;
      if (event.kind === 'migration-applied') {
        committed.push(event.id);
        current = undefined;
      }
    },
    existingSchema: true,
    existingFile: !!options.verifyTarget,
  });
  try {
    return await observer.track('deploy', async () => {
      const guard = deploymentGuard(
        config,
        cwd,
        runtime,
        plan,
        options.acceptRisk,
        observer.verified,
      );
      const result = await runtime.migrator.deploy(async (files, count, ids) => {
        if (options.verifyTarget) {
          try {
            if (
              (await options.verifyTarget({
                query: runtime.executor.query.bind(runtime.executor),
              })) !== true
            )
              throw diagnostic('startup_target');
          } catch {
            throw diagnostic('startup_target');
          }
        }
        // Restarts still verify identity, history and final drift.
        if (files.length !== count) {
          await guard(files, count, ids);
          if (options.rolling) {
            const { checkRollout } = await import('./rolling.js');
            await checkRollout(config, cwd, files, ids, options.rolling);
          }
        }
      });
      if (result.drift.length) throw diagnostic('startup_drift');
      return result;
    });
  } catch (error) {
    throw new StartupMigrationError(error, committed, current);
  } finally {
    await runtime.close();
  }
}
