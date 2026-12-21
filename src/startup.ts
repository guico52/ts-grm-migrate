import { loadConfig, type MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { manifestPath } from './manifest.js';
import { createRuntime } from './runtime.js';
import { telemetry } from './telemetry.js';
import { deploymentGuard } from './workflow.js';

/** Await before binding a port. Never generates SQL or resolves failed migrations. */
export async function migrateOnStart(
  options: {
    cwd?: string;
    config?: MigrateConfig | string;
    requirePlan?: string;
    acceptRisk?: string;
  } = {},
) {
  const cwd = options.cwd ?? process.cwd();
  const config =
    typeof options.config === 'object'
      ? options.config
      : (await loadConfig(cwd, options.config)).config;
  const plan =
    options.requirePlan === undefined ? undefined : manifestPath(cwd, options.requirePlan);
  if (options.acceptRisk !== undefined && (!plan || !/^[a-f0-9]{64}$/.test(options.acceptRisk)))
    throw diagnostic('plan_path');
  const observer = telemetry(cwd);
  const runtime = await createRuntime(config, cwd, { metrics: observer.metrics });
  try {
    return await observer.track('deploy', async () => {
      const guard = plan
        ? deploymentGuard(config, cwd, runtime, plan, options.acceptRisk, observer.verified)
        : undefined;
      const result = await runtime.migrator.deploy(
        guard
          ? async (files, count, ids) => {
              // Restarts with no pending SQL still validate checksums and final drift.
              if (files.length !== count) await guard(files, count, ids);
            }
          : undefined,
      );
      if (result.drift.length) throw diagnostic('startup_drift');
      return result;
    });
  } finally {
    await runtime.close();
  }
}
