import { DiagnosticError } from '../diagnostics/error.js';
import type { SchemaDrift } from '../drift.js';
import type { DeployResult, MigrationStatus } from '../migrator.js';
import { deploymentFailure } from '../recovery.js';
import type { ParsedArgs } from './types.js';

export type Summary = { summary: Record<string, unknown>; reason?: string };
export type Report = (
  result: Summary | MigrationStatus | DeployResult | { drift: readonly SchemaDrift[] },
) => void;

// Only expose structured fields. Driver errors, connection details, SQL and
// drift descriptions can contain credentials or application data.
export async function runJson(
  args: ParsedArgs,
  commands: readonly string[],
  execute: (report: Report) => Promise<number>,
  log: (message: string) => void,
  progress: { applied: string[]; current?: string; metrics?: import('../telemetry.js').Metrics },
): Promise<number> {
  const { command, flags } = args;
  const valid = command !== undefined && commands.includes(command);
  const output: Record<string, unknown> = { command: valid ? command : null };
  const start = Date.now();
  let code = 1;
  let reason = 'invalid_options';
  if (
    valid &&
    flags.get('json') === true &&
    !flags.has('detail') &&
    !flags.has('interactive') &&
    !flags.has('markdown')
  ) {
    try {
      code = await execute((result) => {
        if ('summary' in result) {
          Object.assign(output, result.summary);
          reason = result.reason ?? 'execution_error';
        } else if ('pending' in result) {
          output.applied = result.applied;
          output.pending = result.pending;
          reason = 'pending';
        } else {
          output.drift = result.drift.map(({ table }) => ({ table }));
          if ('applied' in result) {
            output.applied = result.applied;
            output.skipped = result.skipped;
          }
          reason = 'drift';
        }
      });
    } catch (error) {
      reason = 'execution_error';
      if (command === 'deploy')
        output.failure = deploymentFailure(error, progress.applied, progress.current);
      if (error instanceof DiagnosticError) {
        output.diagnostic = error.key;
        if (
          /^(flow_checkpoints_|flow_store_|snapshot_)/.test(error.key) ||
          ['migrator_4', 'migrator_5', 'migrator_6', 'history_order'].includes(error.key)
        )
          reason = 'history_error';
      }
    }
  }
  if (command === 'rollback') {
    output.rolledBack = progress.applied;
    if (progress.current) output.failedAt = progress.current;
  }
  if (progress.metrics) output.metrics = progress.metrics;
  if (command === 'deploy') {
    output.durationMs = Date.now() - start;
    output.applied = progress.applied;
    if (progress.current) {
      output.failedAt = progress.current;
      output.recovery = 'Inspect tgm status and the database before tgm resolve.';
    }
  }
  log(
    JSON.stringify({
      ...output,
      ok: code === 0,
      exitCode: code,
      reason: code === 0 ? null : reason,
    }),
  );
  return code;
}
